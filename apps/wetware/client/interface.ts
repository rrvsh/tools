export const layout = `<div id="global"></div><div id="workspace"><button id="cover" aria-label="close sessions"></button><section id="pane"><header class="row"><button id="sessions" aria-controls="picker" aria-label="sessions">sessions</button><span id="thread-title"></span><button id="resume" hidden>resume</button><button class="end" id="options" aria-label="settings">settings</button></header><div id="project"></div><div id="local"></div><div id="empty">Choose a session or start one with +.</div><footer id="composer"><div role="status" id="notice"></div><div id="activity"></div><div id="quote"></div><div class="row"><button id="latest" hidden>latest ↓</button><button id="abort" hidden>stop</button><button id="follow" class="end" hidden>follow up</button><button id="send" class="end">send</button></div></footer></section></div>`;
export const template = `export default function ({root, action, signal}) {
 const reply = document.createElement('button');
 reply.textContent = 'reply to selection';
 reply.onpointerdown = e => e.preventDefault();
 reply.onclick = () => action('quote', String(getSelection()));
 root.append(reply);
}`;
export const shellExample = `export default function ({root}) {
 const back = document.createElement('button');
 back.textContent = 'restore wetware';
 back.onclick = () => location.assign('/?rescue');
 root.append('alternative interface · ', back);
}`;
