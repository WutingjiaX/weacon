import { parentPort, workerData } from 'node:worker_threads';
import { readNativeHistorySync, type NativeHistoryRequest } from './session-history-reader.js';
import type { HistoryWorkerReply } from './session-history-jobs.js';

if (!parentPort) throw new Error('session history worker requires a parent port');
let reply: HistoryWorkerReply;
try { reply = { result: readNativeHistorySync(workerData as NativeHistoryRequest) }; }
catch (error) { reply = { error: error instanceof Error ? error.message : String(error) }; }
parentPort.postMessage(reply);
parentPort.close();
