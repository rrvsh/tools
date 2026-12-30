declare module "*markdown.js" {
  export default function markdownIt(opts: object): {
    render(text: string): string;
  };
}
declare module "*remend.js" {
  export default function remend(text: string): string;
}
