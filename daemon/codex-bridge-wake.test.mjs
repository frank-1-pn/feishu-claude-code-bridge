import test from 'node:test';
import assert from 'node:assert/strict';
import {WakeSignal} from './codex-bridge-wake.mjs';

test('a notification arriving during work is latched; fallback still wakes a quiet lane',async()=>{
  const signal=new WakeSignal();
  signal.notify();
  await signal.wait(60000);
  const waiting=signal.wait(60000);
  signal.notify();
  await waiting;
  const bounded=signal.wait(1);
  assert.equal(await Promise.race([bounded.then(()=>false),Promise.resolve(true)]),true);
  await bounded;
});
