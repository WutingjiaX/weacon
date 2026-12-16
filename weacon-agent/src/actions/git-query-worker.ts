import { taskGit } from './git-query.js';
import type { GitQueryRequest } from './git-query-service.js';

process.on('message', (message: GitQueryRequest) => {
  void taskGit(message.payload).then((result) => {
    if (process.connected) process.send?.({ id: message.id, result });
  });
});

process.on('disconnect', () => {
  if (process.platform !== 'win32') process.kill(-process.pid, 'SIGKILL');
  else process.exit(0);
});
