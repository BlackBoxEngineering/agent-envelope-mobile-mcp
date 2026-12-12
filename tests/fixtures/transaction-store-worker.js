import { FileTransactionalExecutionStore } from '../../src/execution/transactional-store.js';

const [path, mode, value] = process.argv.slice(2);
const store = new FileTransactionalExecutionStore({ path });

if (mode === 'reserve') {
  const result = await store.reserve({ delegateId: value, min: 10, max: 100 });
  process.stdout.write(`${JSON.stringify(result)}\n`);
} else if (mode === 'consume') {
  const result = await store.consume(value);
  process.stdout.write(`${JSON.stringify(result)}\n`);
} else {
  throw new Error(`unsupported worker mode: ${mode}`);
}
