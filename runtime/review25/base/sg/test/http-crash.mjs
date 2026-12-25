import { Store } from '../store.mjs';
import { Journal } from '../journal.mjs';
import { makeServer } from '../server.mjs';

const store = new Store(process.argv[2], { journal: new Journal(process.argv[3]) });
const apply = store.apply.bind(store);
store.apply = (ops, options) => apply(ops, {
  ...options, ...(options?.receipt?.id === 'in-flight' ? { beforeCommit() {
    console.log('uncommitted');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
  } } : {}),
});
const server = makeServer({ store, token: 'test-only-token-not-a-credential' });
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
