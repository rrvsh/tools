"""Package the real Pi Web mobile UI; no server or localhost listener."""
import json
from pathlib import Path
import sys

source, out = map(Path, sys.argv[1:])
index = (source / 'templates/index.html').read_text()
index = index.replace('{{ name }}', 'perseus').replace('{{ sidebar|safe }}', '')
index = '\n'.join(line for line in index.splitlines() if not line.startswith(('<link rel="manifest', '<link rel="icon', '<link rel="apple-touch-icon', '<script defer src="/htmx.js')))
index = index.replace('<script defer src="/settings.js">', '''<script defer src="/markdown.js"></script>
<script defer src="/data.js"></script>
<script defer src="/phone.js"></script>
<script defer src="/settings.js">''')
(out / 'index.html').write_text(index)
(out / 'data.js').write_text('window.phoneData=' + json.dumps({
    'chat': (source / 'templates/chat.html').read_text(),
    'schema': json.loads((source / 'settings.json').read_text()),
}) + ';')
js = (source / 'assets/app.js').read_text()
js = js[:js.index('if (window.isSecureContext')] + js[js.index('let keyboardOpen'):]
(out / 'app.js').write_text(js)
js = (source / 'assets/settings.js').read_text().replace('Changes apply to every browser using this interface host.', 'Changes apply to this phone.')
js = js[:js.index('    const url = URL.createObjectURL')] + '    Peer.exportSettings(json);\n  }\n\n' + js[js.index('  function validate(data)'):]
(out / 'settings.js').write_text(js)
