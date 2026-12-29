import { list } from './remote-list.js';
import { workspaceContext } from './remote-context.js';
import { prepareDelete, prepareMove, commitMutation, type FrozenMutation } from './remote-mutate.js';
import { prepareWrite, commitWrite, type FrozenWrite } from './remote-write.js';
import { check } from './common.js';
import { Uploads } from './remote-upload.js';
import { search } from './remote-search.js';
import { readFilePage } from './remote-read.js';
import { gitQuery } from './remote-git.js';
import type { FileArgs, FileBinding } from './remote-path.js';
export { head, headDelta, saveHeadDelta, type Head } from './remote-git.js';
export type { FrozenWrite } from './remote-write.js';
export type { FileArgs, FileBinding } from './remote-path.js';

export class RemoteFiles {
  private uploads = new Uploads();
  constructor(private readonly state: string) {}

  prepare(binding: FileBinding, action: string, args: FileArgs) {
    if (args.upload_id !== undefined) {
      check(
        action === 'remote.write' && args.content === undefined,
        'Specify either content or upload_id',
      );
      return prepareWrite(binding, action, {
        ...args,
        content: this.uploads.consume(binding, args.upload_id),
      });
    }
    if (action === 'remote.delete') return prepareDelete(binding, args);
    if (action === 'remote.move') return prepareMove(binding, args);
    return prepareWrite(binding, action, args);
  }

  commit(binding: FileBinding, frozen: FrozenWrite | FrozenMutation) {
    if (frozen.action === 'remote.move' || frozen.action === 'remote.delete')
      return commitMutation(binding, frozen);
    return commitWrite(binding, frozen);
  }

  async query(binding: FileBinding, action: string, args: FileArgs) {
    if (action === 'remote.upload') return this.uploads.put(binding, args);
    if (action === 'remote.list') return list(binding, args);
    if (action === 'remote.context') return workspaceContext(binding);
    if (action === 'remote.git') return gitQuery(this.state, binding, args);
    if (action === 'remote.read') return readFilePage(binding, args);
    if (action === 'remote.search') return search(binding, args);
    throw Error('Unsupported remote query');
  }
}
