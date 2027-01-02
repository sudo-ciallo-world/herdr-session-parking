"""Foreground child of the existing hidden Termote launcher, for serve --service only.

The private pipe accepts just the child Termote PID. Ordinary Herdr RPCs remain
byte streams. Only the exact per-pane part of an acknowledged events.subscribe
can be multiplexed. Losing a source closes the subscription so Termote runs its
normal reconnect + resnapshot. While disconnected the original request is used.
"""
import asyncio as a
import contextlib
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import uuid

ROOT=Path(__file__).resolve().parent
PREFIX='\\\\.\\pipe\\'
STATUS='pane.agent_status_changed'
MAX_LINE=8*1024*1024
def packet(value):
    return json.dumps(value,ensure_ascii=False,separators=(',',':')).encode('utf-8')+b'\n'
def address(path):
    return path if path.startswith(PREFIX) else PREFIX+path
def client_socket(path):
    return path[:-5]+'-client.sock' if path.lower().endswith('.sock') else path+'-client.sock'
def check(ok):
    if not ok:raise ConnectionError('pipe or coverage changed')
def dependencies():
    global psutil,cap,wu,api
    if str(ROOT) not in sys.path:sys.path.insert(0,str(ROOT))
    import psutil,status_capability as cap,_winapi as api
    from asyncio import windows_utils as wu

def pipe_pid(handle,client=False):
    import ctypes as c
    pid=c.c_ulong()
    query=cap.k.GetNamedPipeClientProcessId if client else cap.k.GetNamedPipeServerProcessId
    check(query(c.c_void_p(handle),c.byref(pid)))
    return pid.value

def server_handle(name,first):
    flags=api.PIPE_ACCESS_DUPLEX|api.FILE_FLAG_OVERLAPPED
    if first:flags|=api.FILE_FLAG_FIRST_PIPE_INSTANCE
    # Byte mode, local clients only.
    return wu.PipeHandle(api.CreateNamedPipe(name,flags,8,255,65536,65536,1000,api.NULL))
def streams(h):
    loop=a.get_running_loop()
    reader=a.StreamReader(limit=MAX_LINE)
    protocol=a.StreamReaderProtocol(reader)
    transport=loop._make_duplex_pipe_transport(h,protocol)
    return reader,a.StreamWriter(transport,protocol,reader,loop)
async def connect(path,expected=None):
    # Never permit impersonation through a spurious pipe.
    for n in range(8):
        try:
            handle=api.CreateFile(path,0xc0000000,0,api.NULL,3,api.FILE_FLAG_OVERLAPPED|0x110000,api.NULL)
            break
        except Exception as e:
            if getattr(e,'winerror',None)!=231 or n==7:raise
            await a.sleep(.02*(n+1))
    try:
        if expected:check(pipe_pid(handle)==expected)
    except Exception:
        api.CloseHandle(handle)
        raise
    return streams(wu.PipeHandle(handle))
async def forward(reader,writer,initial=b''):
    block=initial
    while True:
        if block:
            writer.write(block)
            await writer.drain()
        block=await reader.read(65536)
        if not block:return
async def forward_events(reader,writer,gate):
    # A byte-mode pipe can split a JSON line anywhere. Allow a status event
    # between complete lines, never between chunks of an unfinished line.
    # Do not hold the gate while waiting for the first byte of a new line.
    while True:
        block=await reader.read(65536)
        if not block:return
        async with gate:
            while True:
                writer.write(block)
                await writer.drain()
                if block.endswith(b'\n'):break
                block=await reader.read(65536)
                if not block:raise ConnectionError('incomplete subscription message')
async def until_first(*routines):
    tasks=[a.create_task(c) for c in routines]
    try:
        done,_=await a.wait(tasks,return_when=a.FIRST_COMPLETED)
        for task in done:task.result()
    finally:
        for task in tasks:task.cancel()
        await a.gather(*tasks,return_exceptions=True)
def separate(line):
    # Unknown or extended wire formats pass intact.
    if b'events.subscribe' not in line:return
    try:
        msg=json.loads(line)
        if msg['method']!='events.subscribe' or set(msg['params'])!={'subscriptions'}:return
        subs=msg['params']['subscriptions']
        ids={r['pane_id'] for r in subs if r['type']==STATUS and set(r)=={'pane_id','type'}}
        keep=[r for r in subs if r['type']!=STATUS]
        if not ids or not keep or len(ids)+len(keep)!=len(subs) or not all(isinstance(s,str) and s for s in ids):return
        msg['params']['subscriptions']=keep
        return ids,packet(msg),msg['id'],len(keep)
    except (ValueError,TypeError,KeyError):return

class Bridge:
    def __init__(self,env,executable,lab=None):
        dependencies()
        self.lab=lab
        self.exe=Path(executable)
        self.local=Path(env['LOCALAPPDATA'])/'HerdrSessionParking'
        self.backend=address(env.get('HERDR_SOCKET_PATH') or str(Path(env['APPDATA'])/'herdr/herdr.sock'))
        self.backend_client=client_socket(self.backend)
        self.front=str(self.local/('termote-'+uuid.uuid4().hex+'.sock'))
        self.name=address(self.front)
        self.client_name=address(client_socket(self.front))
        digest=hashlib.sha256(self.backend.lower().encode()).hexdigest()[:24]
        self.desc=self.local/f'status-{digest}.json'
        self.state=self.local/'termote-bridge.json'
        self.child=None
        self.child_started=None
        self.connections=set()
        self.stats=dict(pid=os.getpid(),shared=0,direct=0,reconnects=0,notices=0,requests=0,denied=0,client_streams=0)
        self.waiting=server_handle(self.name,True)
        self.client_waiting=server_handle(self.client_name,True)
        self.loop=a.create_task(self.listen())
        self.client_loop=a.create_task(self.listen_client())
    def save(self):
        # No packet fields or per-event disk writes.
        try:
            tmp=self.state.with_suffix(f'.{os.getpid()}.tmp')
            tmp.write_bytes(packet(dict(self.stats,time=time.time())))
            os.replace(tmp,self.state)
        except OSError:pass
    def bind(self,pid):
        self.child=pid
        try:
            self.child_started=psutil.Process(pid).create_time()
        except Exception:
            self.child_started=None
        self.stats['termote']=pid
        self.save()
    def allowed(self,pid):
        if not self.child or not pid:return False
        if pid==self.child:return True
        try:
            cur=psutil.Process(pid)
            for _ in range(4):
                parent=cur.parent()
                if not parent:return False
                if parent.pid==self.child:
                    return self.child_started is None or abs(parent.create_time()-self.child_started)<1.0
                cur=parent
        except Exception:
            return False
        return False
    async def listen(self):
        loop=a.get_running_loop()
        while True:
            try:pipe=await loop._proactor.accept_pipe(self.waiting)
            except (BrokenPipeError,ConnectionResetError):
                old=self.waiting
                self.waiting=server_handle(self.name,False)
                old.close()
                continue
            self.waiting=server_handle(self.name,False)
            try:
                check(self.allowed(pipe_pid(pipe.fileno(),client=True)))
                conn=a.create_task(self.route(*streams(pipe)))
                self.connections.add(conn)
                conn.add_done_callback(self.connections.discard)
            except Exception:
                self.stats['denied']+=1
                pipe.close()
    async def listen_client(self):
        loop=a.get_running_loop()
        while True:
            try:pipe=await loop._proactor.accept_pipe(self.client_waiting)
            except (BrokenPipeError,ConnectionResetError):
                old=self.client_waiting
                self.client_waiting=server_handle(self.client_name,False)
                old.close()
                continue
            self.client_waiting=server_handle(self.client_name,False)
            try:
                check(self.allowed(pipe_pid(pipe.fileno(),client=True)))
                conn=a.create_task(self.route_client(*streams(pipe)))
                self.connections.add(conn)
                conn.add_done_callback(self.connections.discard)
            except Exception:
                self.stats['denied']+=1
                pipe.close()
    async def route_client(self,reader,writer):
        server=None
        try:
            self.stats['client_streams']+=1
            upstream,server=await connect(self.backend_client)
            await until_first(forward(reader,server),forward(upstream,writer))
        except Exception as e:
            if self.lab:self.lab['errors'].append(('client',type(e).__name__,getattr(e,'winerror',None),e.__traceback__.tb_lineno))
        finally:
            if server:server.close()
            writer.close()
    async def relay(self,ids):
        writer=None
        try:
            async with a.timeout(1.7):
                if self.desc.stat().st_size>1024:return
                meta=json.loads(self.desc.read_bytes())
                id_=str(uuid.UUID(meta['id']))
                node=psutil.Process(int(meta['pid']))
                parent=node.parent()
                check(node.name().lower()=='node.exe')
                if self.lab:
                    check(self.lab['name'] in self.backend and node.pid==self.lab['watch'] and parent.pid==os.getpid())
                else:
                    check(Path(node.cmdline()[1]).samefile(ROOT/'watcher.mjs'))
                    check(parent.name().lower()=='pythonw.exe' and Path(parent.cmdline()[1]).samefile(ROOT/'launch.pyw'))
                key=cap.fetch(parent.pid)
                reader,writer=await connect(PREFIX+'herdr-status-v1-'+id_,node.pid)
                hello=json.loads(await reader.readline())
                check(hello['v']==1 and ids.issubset(hello['panes']))
                writer.write(key)
                await writer.drain()
                while True:
                    response=await reader.readline()
                    if response==b'\n':continue
                    v=json.loads(response)
                    if 'pane' in v:continue
                    check(v['v']==2 and ids.issubset(v['panes']))
                    self.stats.pop('reason',None)
                    result=(reader,writer)
                    writer=None
                    return result
        except Exception as e:
            self.stats['reason']=type(e).__name__
            if self.lab:self.lab['failures'].append((type(e).__name__,getattr(e,'winerror',None)))
        finally:
            if writer:writer.close()
    async def relay_events(self,reader,dst,ids,gate):
        while True:
            data=await a.wait_for(reader.readline(),5.5)
            if data==b'\n':continue
            check(data)
            event=json.loads(data)
            check(event['event']==STATUS)
            if event['data']['pane_id'] in ids:
                async with gate:
                    dst.write(data)
                    await dst.drain()
                self.stats['notices']+=1
                if self.lab:self.lab['events'].append(event)
    async def retry(self,ids):
        while True:
            await a.sleep(10)
            recovered=await self.relay(ids)
            if recovered:
                recovered[1].close()
                self.stats['reconnects']+=1
                return
    async def route(self,reader,writer):
        server=relay=None
        mode=None
        try:
            self.stats['requests']+=1
            try:line=await reader.readuntil(b'\n')
            except a.LimitOverrunError:line=b''
            part=separate(line)
            if self.lab:
                self.lab['calls'].append(json.loads(line)['method'])
            if part:
                ids,smaller,request_id,global_count=part
                relay=await self.relay(ids)
                self.stats.update(panes=len(ids),global_events=global_count)
            upstream,server=await connect(self.backend)
            if not part:
                await until_first(forward(reader,server,line),forward(upstream,writer))
                return
            server.write(smaller if relay else line)
            await server.drain()
            ack=await upstream.readline()
            writer.write(ack)
            await writer.drain()
            v=json.loads(ack)
            check(v['id']==request_id and v['result']['type']=='subscription_started')
            mode='shared' if relay else 'direct'
            self.stats[mode]+=1
            self.save()
            if self.lab:self.lab['subs'].append((mode,len(ids),global_count))
            if relay:
                gate=a.Lock()
                await until_first(forward(reader,server),forward_events(upstream,writer,gate),
                                  self.relay_events(relay[0],writer,ids,gate))
            else:
                await until_first(forward(reader,server),forward(upstream,writer),self.retry(ids))
        except Exception as e:
            if self.lab:self.lab['errors'].append((mode,type(e).__name__,getattr(e,'winerror',None),e.__traceback__.tb_lineno))
        finally:
            if mode:
                self.stats[mode]-=1
                self.save()
            if relay:relay[1].close()
            if server:server.close()
            writer.close()
    async def close(self):
        self.loop.cancel()
        self.client_loop.cancel()
        await a.gather(self.loop,self.client_loop,return_exceptions=True)
        self.waiting.close()
        self.client_waiting.close()
        tasks=list(self.connections)
        for t in tasks:t.cancel()
        await a.gather(*tasks,return_exceptions=True)

async def serve(executable):
    env=dict(os.environ)
    bridge=None
    try:
        bridge=Bridge(env,executable)
        env['HERDR_SOCKET_PATH']=bridge.front
        # Both endpoints need to service acknowledgements within the original
        # timeout, including during CPU saturation. Do not request high priority.
        with contextlib.suppress(psutil.Error,OSError):
            owner=psutil.Process()
            if owner.nice()==psutil.BELOW_NORMAL_PRIORITY_CLASS:
                owner.nice(psutil.NORMAL_PRIORITY_CLASS)
    except Exception:
        pass # No adapter dependencies or pipe: original invocation and environment.
    try:
        child=subprocess.Popen([executable,'serve','--service'],env=env,creationflags=subprocess.CREATE_NO_WINDOW)
        if bridge:bridge.bind(child.pid)
        return await a.to_thread(child.wait)
    finally:
        if bridge:await bridge.close()
if __name__=='__main__':
    executable=Path(sys.argv[1]).resolve(strict=True)
    if executable.name.lower()!='termote.exe' or len(sys.argv)!=2:sys.exit(2)
    sys.exit(a.run(serve(executable)))
