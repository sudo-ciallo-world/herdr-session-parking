import sys,os,psutil,time,pathlib,shutil
sys.path.insert(0,os.getcwd())
import verify_park_matrix as m
m.RUN.mkdir()
if sys.argv[1]=='new':
 d=pathlib.Path('runtime/review25/candidate').resolve()
 m.EXE=str(d/'herdr.exe')
server=m.launch('bench',[m.EXE,'--session',m.SESSION,'server'])
try:
 m.wait(lambda:m.cli('workspace','list'))
 root=m.cli('workspace','create','--cwd',str(m.RUN),'--label','IOBench')['root_pane']
 proc=psutil.Process(server.pid)
 for n in (1,15):
  if n>1:
   for i in range(14):
    p=m.cli('tab','create','--workspace',root['workspace_id'],'--cwd',str(m.RUN),'--no-focus')['root_pane']
  time.sleep(8)
  def snap():return time.monotonic(),proc.cpu_times()[:2],proc.io_counters()
  t,c,b=snap();time.sleep(60);t2,c2,b2=snap()
  print(sys.argv[1],server.pid,n,t2-t,[(v-u)*100/(t2-t) for v,u in zip(c2,c)],[v-u for v,u in zip(b2,b)],flush=True)
finally:
 if server.poll() is None:m.cli('server','stop');server.wait(20)
