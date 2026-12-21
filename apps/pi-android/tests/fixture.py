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


async def main():
    async with await asyncssh.create_server(Fixture, '127.0.0.1', 18873,
                server_host_keys=['fixture_key'], process_factory=handle):
        await asyncio.Future()


asyncio.run(main())
