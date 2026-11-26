// Two small helpers the worker's modules share (background.js, recording.js). Pure: no Chrome here.

/** Waits `ms` milliseconds. */
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** An IndexedDB request as a Promise of its result. */
export const idbReq = (r) => new Promise((res, rej) => ((r.onsuccess = () => res(r.result)), (r.onerror = () => rej(r.error))));
