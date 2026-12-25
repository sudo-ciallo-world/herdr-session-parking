def info():
    a=live()
    return [sid(),a.get('title'),next(t for t in snap()['tabs'] if t['tab_id']==p['tab_id']).get('label')]
def settled():
    if not sid() or live()['agent_status'] in ['working','blocked']:return
    return ready()
def watcher():return wait(lambda:json.loads((R/'watcher-state.json').read_text('utf8')),4)
def run():
    before=wait(settled,45)
    orig=info()
    log('original',orig,before['effective'])
    j=R/'parked'/(orig[0]+'.json')
    def record():return json.loads(j.read_text('utf8'))
    def parked():return live().get('agent')=='parked-'+kind and record()['status']=='parked'
    def awake():return live().get('agent')==kind and record()['status']=='awake' and sid()==orig[0]
    for i in range(int(os.environ.get('N',5))):
        wait(lambda:any(x['pane_id']==pid and not x['above'] for x in watcher()['positions']))
        if i==0 and os.environ.get('DRAFT','1')=='1':
            m.send(p,'unsent-review-2512',None)
            move(p,True)
            wait(lambda:'草稿' in (live().get('tokens') or {}).get('parking_hold',''),20)
            log('held',watcher()['pending'])
            restart()
            wait(lambda:watcher().get('layout_ready_at'))
            time.sleep(4)
            assert 'unsent-review-2512' in screen() and info()==orig and watcher()['pending']
            log('draft unchanged after restart',info())
            key('ctrl+u')
            wait(lambda:'unsent-review-2512' not in screen(),6)
        else:move(p,True)
        t=time.time()
        wait(parked,45)
        assert record()['pane']['session_id']==orig[0]
        log('parked',i+1,round(time.time()-t,2),live().get('title'),record()['waiter']['pid'])
        time.sleep(1)
        move(p,False)
        wait(awake,55)
        after=wait(settled,55)
        wait(lambda:info()==orig,12)
        assert after['effective']==before['effective'],(after['effective'],before['effective'])
        log('awake',i+1,round(time.time()-t,2),info(),after['effective'])
try:run()
except Exception:
    traceback.print_exc()
    show()
    print(watcher()['pending'],watcher()['last_error'])
    raise
