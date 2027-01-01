'use strict';
const net = require('node:net');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');
const { join, isAbsolute } = require('node:path');
const { homedir } = require('node:os');

exports.requestText = ids => `Respond in English to Rafiq's voice transcript IDs ${ids.join(', ')} only. Ask if missing.`;

exports.listen = (piPath, runtime, connect = require('./live.cjs').connect,
  root = join(process.env.XDG_RUNTIME_DIR, 'pi-voice')) => {
  fs.mkdirSync(root, { mode:0o700, recursive:true });
  const info = fs.lstatSync(root);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077) throw Error('Unsafe voice directory');
  const path = join(root, 'agent.sock');
  let active;
  const server = net.createServer(phone => {
    phone.on('error', () => phone.destroy());
    if (active) return phone.end('{"type":"error","text":"Voice busy"}\n');
    active = phone;
    let pi, live, pending, delegation, started = false, ready = false, finished = false;
    const call = new AbortController();
    const seen = new Set(), ids = [], early = [];
    const buffers = { Rafiq: {text:''}, Live: {text:''} };
    let retry;
    function emit(event) {
      if (!finished && !phone.destroyed) phone.write(JSON.stringify(event)+'\n');
    }
    function close(text, notify = true) {
      if (finished) return;
      // The relay publishes its own terminal event and closes the socket on stop.
      if (notify && !phone.readableEnded) emit(text ? {type:'error',text} : {type:'closed'});
      finished = true;
      call.abort();
      clearTimeout(retry);
      for (const b of Object.values(buffers)) clearTimeout(b.timer);
      pi?.destroy();
      phone.end();
      active = undefined;
      if (live) Promise.resolve(live.close()).catch(()=>{});
    }
    function submit() {
      if (finished || pending || !ids.length || buffers.Rafiq.text) return;
      const key = randomUUID().replaceAll('-','');
      pending = { key, ids:ids.splice(0), delegation };
      delegation = null;
      pi.write(JSON.stringify({type:'submit',key,text:exports.requestText(pending.ids)})+'\n');
    }
    function event(e) {
      if (finished) return;
      if (!live) { if (early.length < 100) early.push(e); return; }
      if (e.event_id) {
        if (seen.has(e.event_id)) return;
        seen.add(e.event_id);
        if (seen.size > 4096) seen.delete(seen.values().next().value);
      }
      if (e.type === 'session.closed') return close();
      if (e.type === 'error') return close('Live reported an error.');
      if (e.type === 'session.delegation.created') {
        if (pending && !pending.delegation) pending.delegation = e.delegation?.id;
        else delegation = e.delegation?.id;
        return;
      }
      const speaker = e.type === 'session.input_transcript.delta' ? 'Rafiq' : e.type === 'session.output_transcript.delta' ? 'Live' : null;
      if (!speaker || typeof e.delta !== 'string' || !e.delta) return;
      const b = buffers[speaker];
      if (!b.text) b.timestamp = Date.now();
      b.text += e.delta;
      if (b.text.length > 8000) return close('Speech too long. Please reconnect.');
      clearTimeout(b.timer);
      b.timer = setTimeout(()=>{
        const text = b.text.trim(); b.text = '';
        if (!text || finished) return;
        const key = randomUUID().replaceAll('-','');
        emit({type:'transcript',speaker,text});
        pi.write(JSON.stringify({type:'transcript',key,speaker,text,timestamp:b.timestamp})+'\n');
        if (speaker === 'Rafiq') { ids.push(key); submit(); }
      }, speaker === 'Rafiq' ? 1000 : 2000);
    }
    phone.on('close',()=>close(undefined, false));
    phone.on('end',()=>close(undefined, false));
    phone.setTimeout(10000,()=>close('No offer received.'));
    // Only a start frame and an optional stop are expected on this socket.
    let remaining = 128 * 1024 + 64;
    phone.on('data', chunk => {
      remaining -= chunk.length;
      if (remaining < 0) { close('Invalid command.'); phone.destroy(); }
    });
    createInterface({input:phone}).on('error',()=>close()).on('line',line=>{
      if (finished) return;
      let req;
      try { req = JSON.parse(line); } catch { return close('Invalid command.'); }
      if (req?.type === 'stop') return close(undefined, false);
      if (started || !['start', 'webStart'].includes(req?.type) || typeof req.sdp !== 'string') return close('Invalid offer.');
      if (req.type === 'webStart' && (typeof req.wetwareRuntime !== 'string' ||
          req.wetwareRuntime !== process.env.WETWARE_RUNTIME))
        return close('Session changed. Reopen this thread and call again.');
      started = true;
      phone.setTimeout(0);
      pi = net.connect(piPath,()=>pi.write(JSON.stringify({op:'voice',runtime,history:false})+'\n'));
      pi.on('error',()=>close('Pi unavailable.'));
      pi.on('close',()=>close('Pi disconnected.'));
      createInterface({input:pi}).on('error',()=>close()).on('line',async data=>{
        try {
          const msg = JSON.parse(data);
          if (finished) return;
          if (msg.type === 'ready') {
            if (ready) return;
            ready = true;
            // A temporary key overrides the remembered one only until logout.
            const temporary = join(process.env.XDG_RUNTIME_DIR, 'pi-voice');
            const state = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
            const directory = fs.lstatSync(join(temporary, 'openai'), {throwIfNoEntry:false})
              ? temporary : join(state, 'pi-voice');
            if (!fs.lstatSync(join(directory, 'openai'), {throwIfNoEntry:false}))
              return close('No OpenAI project key on Nemesis. Run apps/pi-voice/pair.py --remember in a private terminal.');
            const folder = fs.lstatSync(directory);
            if (!isAbsolute(directory) || !folder.isDirectory() || folder.uid !== process.getuid() || folder.mode & 0o077) throw Error();
            const fd = fs.openSync(join(directory, 'openai'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
            let apiKey;
            try {
              const key = fs.fstatSync(fd);
              if (!key.isFile() || key.uid !== process.getuid() || key.mode & 0o077 || key.size > 4096) throw Error();
              apiKey = fs.readFileSync(fd, 'utf8').trim();
              if (!/^sk-[!-~]+$/.test(apiKey)) throw Error();
            } finally { fs.closeSync(fd); }
            if (req.wetwareRuntime !== undefined && req.wetwareRuntime !== process.env.WETWARE_RUNTIME)
              return close('Session changed. Reopen this thread and call again.');
            const session = await connect({
              apiKey, sdp:req.sdp, voice:req.voice, voicePrompt:req.voicePrompt, signal:call.signal,
              onEvent:event, onClose:()=>close('Live disconnected.')
            });
            if (finished) return session.close();
            live = session;
            emit({type:'answer',sdp:live.answer});
            early.splice(0).forEach(event);
            return;
          }
          if (!pending || msg.key !== pending.key) return;
          if (msg.type === 'rejected') {
            // Only explicit rejection is safe to retry, never an ambiguous result.
            ids.unshift(...pending.ids); delegation ??= pending.delegation; pending = null;
            clearTimeout(retry); retry = setTimeout(submit,1500); return;
          }
          const result = msg.type === 'result';
          if (result) emit({type:'reply',text:msg.text});
          if (result || msg.type === 'accepted') await live.send({type:result?'session.commentary.append':'session.thinking.append',event_id:randomUUID(),delegation_id:pending.delegation || null,content:result?msg.text:''});
          if (msg.type !== 'accepted') { pending = null; submit(); }
        } catch { close('Could not connect Pi and Live. Check desktop pairing and project access.'); }
      });
    });
  });
  server.on('error',()=>console.error('Voice socket unavailable.'));
  server.listen(path);
  return ()=>{active?.destroy();server.close();};
};
