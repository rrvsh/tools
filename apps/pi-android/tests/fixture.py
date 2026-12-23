import asyncio
import asyncssh
import json
import uuid

runtime = str(uuid.uuid4())
accepted = asyncio.Event()


class Fixture(asyncssh.SSHServer):
    def public_key_auth_supported(self):
        return True

    def validate_public_key(self, username, key):
        return username == 'rafiq' and key.get_algorithm() == 'ecdsa-sha2-nistp256'


async def handle(proc):
    assert proc.command == 'zmx-pickerd peer'
    req = json.loads(await proc.stdin.readline())
    op = req['op']
    print(op, flush=True)
    def emit(**values):
        proc.stdout.write(json.dumps(values) + '\n')
    if op == 'local':
        emit(local=True, name='kikir', state='Reachable',
             sessions=[dict(chat=runtime, title='web', state='Waiting')])
    elif op == 'watch':
        assert req['runtime'] == runtime
        emit(messages=[dict(label='Pi', id='a', text='**Hello**')], busy=True, queue=[])
        await asyncio.wait_for(accepted.wait(), 30)
        emit(messages=[dict(label='Pi', id='b', text='Fixture accepted')], busy=False)
        await proc.stdin.read()
    elif op == 'send':
        assert req['runtime'] == runtime and req['text'] == 'fixture only'
        assert req['mode'] == 'followUp' and len(req['key']) == 32
        emit(accepted=True)
        accepted.set()
    else:
        raise AssertionError(op)
    proc.exit(0)


from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading


class Model(BaseHTTPRequestHandler):
    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        count = len([m for m in data['messages'] if m['role'] == 'tool'])
        print('model request', count, flush=True)
        steps = [('bash', {'command': 'printf on-android > proof.txt && cat proof.txt'}),
                 ('edit', {'path': 'proof.txt', 'oldText': 'on-android', 'newText': 'edited-on-android'})]
        if count < len(steps):
            name, args = steps[count]
            delta = dict(role='assistant', tool_calls=[dict(index=0, id=f'tool{count}', type='function',
                         function=dict(name=name, arguments=json.dumps(args)))])
            reason = 'tool_calls'
        else:
            delta = dict(role='assistant', content='local proof complete')
            reason = 'stop'
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        for content, finish in [(delta, None), ({}, reason)]:
            event = dict(id='test', object='chat.completion.chunk', created=1, model='fake',
                         choices=[dict(index=0, delta=content, finish_reason=finish)])
            self.wfile.write(('data: ' + json.dumps(event) + '\n\n').encode())
        self.wfile.write(b'data: [DONE]\n\n')


async def main():
    model = ThreadingHTTPServer(('127.0.0.1', 18874), Model)
    threading.Thread(target=model.serve_forever, daemon=True).start()
    async with await asyncssh.create_server(Fixture, '127.0.0.1', 18873,
                server_host_keys=['fixture_key'], process_factory=handle):
        await asyncio.Future()


asyncio.run(main())
