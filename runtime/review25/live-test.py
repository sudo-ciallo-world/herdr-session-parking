import re
def primary():
    file=lab/'view.json'
    def view():return json.loads(file.read_text('utf8'))
    wait(lambda:file.exists() and view()['ts']>start*1000)
    initial=view()['seq']
    orig=sid()
    text={'agy':'Run Start-Sleep -Seconds 75 with WaitMsBeforeAsync=500. Reply QALIVE immediately. No polling.',
          'codex':'exec_command Start-Sleep -Seconds 75 yield_time_ms 500. Reply QALIVE now. No polling.',
          'claude':'Bash sleep 75 run_in_background=true. Reply QALIVE now. No polling.'}[kind]
    marker='QA'+str(int(start)%100000)
    send(text.replace('QALIVE',marker))
    def replied():return any(re.fullmatch(r'[•●]?\s*'+marker+r'[.。]?',line.strip()) for line in screen().splitlines())
    wait(replied,100)
    replyAt=time.time()
    log('reply',replyAt)
    def check():
        a=live()
        tok=a.get('tokens',{})
        v=view()
        return v['seq']>initial and (tok.get('bg_running')=='true' or tok.get('agy_db_state')=='working') and v['pending'] and any(x.get('background') for x in v['sessions'])
    wait(check,29)
    log('pending and running',time.time()-replyAt,live().get('tokens'))
    (lab/'pending.json').write_text(json.dumps(view()),'utf8')
    pom=pathlib.Path('C:/Users/user/Downloads/meme-calculate-pnl-master/meme-calculate-pnl-master/pomodoro')
    run=sp.run([str(pom/'.venv/Scripts/python.exe'),str(lab.parent/'side.py'),str(lab/'pending.json')],env={**os.environ,'PYTHONPATH':str(pom/'src')},capture_output=True,timeout=22,creationflags=m.FLAGS)
    assert not run.returncode,run.stderr[-550:]
    target=json.loads(run.stdout);log('next_pending_row',target)
    assert target==dict(paneId=pid,terminalId=p['terminal_id'],sessionId=orig)
    cli('agent','focus',target['paneId'])
    wait(lambda:live()['focused'] and not view()['pending'],10)
    log('seen',time.time()-replyAt)
    time.sleep(4)
    assert not view()['pending']
    root=next(x for x in snap()['panes'] if x['pane_id']=='w1:p1')
    cli('tab','focus',root['tab_id'])
    time.sleep(3)
    assert not view()['pending']
    log('still seen')
    move(p,True)
    wait(lambda:(live().get('tokens') or {}).get('parking_hold'),12)
    log('hold',live()['tokens']['parking_hold'])
    wait(lambda:live().get('agent')=='parked-'+kind,145)
    log('parked after work',time.time()-replyAt)
    time.sleep(1);move(p,False)
    wait(lambda:sid()==orig and live().get('agent')==kind,55)
    log('awake',sid())
start=time.time()
(lab/'feed-stop').unlink(missing_ok=True)
feed=sp.Popen(['node',str(lab.parent/'live-feed.mjs'),lab.name],creationflags=m.FLAGS)
try:primary()
except Exception:
    traceback.print_exc();show();raise
finally:
    (lab/'feed-stop').touch()
    assert feed.wait(45)==0
