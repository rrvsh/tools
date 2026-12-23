//! Live previews and completed replies share one safe GFM renderer.
use markdown::{Options, ParseOptions, mdast::Node, to_html_with_options, to_mdast};

pub fn render(text: &str, live: bool) -> String {
    let mut source = text;
    let mut tail = "";
    // Use the parser's actual fence boundaries (including longer fences and
    // nested backticks), not a toggle on every occurrence of three backticks.
    if (live || text.trim_end().ends_with("```"))
        && let Ok(Node::Root(root)) = to_mdast(text, &ParseOptions::gfm())
        && let Some(last) = root.children.last()
        && let Some(position) = last.position()
    {
        let (before, block) = text.split_at(position.start.offset);
        match last {
            Node::Code(_) if !live && block.trim() == "```" => source = before,
            Node::Paragraph(_)
                if live && !block.trim_end_matches([' ', '\t']).ends_with("\n\n")
                // Let GFM resolve closed file links immediately, even when
                // the paragraph is still growing. Raw HTML stays disabled.
                && !block.contains("](") && !block.contains("][") =>
            {
                // An unfinished paragraph can still become a heading or table.
                source = before;
                tail = block;
            }
            _ => {}
        }
    }
    let mut html = to_html_with_options(source, &Options::gfm()).unwrap_or_default();
    if !tail.is_empty() {
        html.push_str("<p class=\"partial\">");
        html.push_str(
            &tail
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;"),
        );
        html.push_str("</p>");
    }
    html
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_at_third_tick_and_finalizes_unmatched_marker() {
        assert!(!render("``", true).contains("<pre>"));
        assert!(render("```", true).contains("<pre>"));
        assert_eq!(render("hi\n\n```", false).trim(), "<p>hi</p>");
        assert!(render("```rs\nfn f() {}", false).contains("language-rs"));
        let code = render("````rs\n```\n````\n\nafter", true);
        assert!(code.contains("```\n</code></pre>"));
        assert!(code.contains("class=\"partial\">after"));
    }

    #[test]
    fn renders_links_before_the_paragraph_finishes() {
        assert!(!render("![a](/tmp/a.png", true).contains("<img"));
        let html = render(
            "![a](/tmp/a.png) [site](/tmp/site.html) <script>bad</script>",
            true,
        );
        assert!(
            html.contains("<img src=\"/tmp/a.png\"") && html.contains("href=\"/tmp/site.html\"")
        );
        assert!(!html.contains("<script>"));
    }

    #[test]
    fn previews_completed_blocks_and_escapes_the_tail() {
        let html = render(
            "## 文\n\n**done**\n\n<script>evil</script>\n\nhi <img onerror=bad>",
            true,
        );
        assert!(html.contains("<strong>done</strong>"));
        assert!(!html.contains("<script") && !html.contains("<img"));
        assert!(render("```js\nalert(1)\n```", false).contains("alert(1)"));
    }
}
