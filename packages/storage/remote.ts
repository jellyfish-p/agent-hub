import { prepareWrite, commitWrite, type FrozenWrite } from './remote-write.js';
import { search } from './remote-search.js';
import { readFilePage } from './remote-read.js';
import { gitQuery } from './remote-git.js';
import type { FileArgs, FileBinding } from './remote-path.js';
export { head, headDelta, saveHeadDelta, type Head } from './remote-git.js';
export type { FrozenWrite } from './remote-write.js';
export type { FileArgs, FileBinding } from './remote-path.js';

export class RemoteFiles {
  constructor(private readonly state: string) {}

  prepare(binding: FileBinding, action: string, args: FileArgs) {
    return prepareWrite(binding, action, args);
  }

  commit(binding: FileBinding, frozen: FrozenWrite) {
    return commitWrite(binding, frozen);
  }

  async query(binding: FileBinding, action: string, args: FileArgs) {
    if (action === 'remote.git') return gitQuery(this.state, binding, args);
    if (action === 'remote.read') return readFilePage(binding, args);
    if (action === 'remote.search') return search(binding, args);
    throw Error('Unsupported remote query');
  }
}
