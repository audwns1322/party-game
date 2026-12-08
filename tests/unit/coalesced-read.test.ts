import { expect,it } from 'vitest';
import { createCoalescedRead } from '../../src/lib/coalescedRead';

it('uses only one backend snapshot for simultaneous reads', async () => {
  let resolve!: (value:number)=>void;
  let calls=0;
  const task=createCoalescedRead(()=>{calls++;return new Promise<number>(r=>{resolve=r;});});
  const first=task();
  const second=task();
  await Promise.resolve();
  expect(calls).toBe(1);
  resolve(42);
  expect(await Promise.all([first,second])).toEqual([42,42]);
  expect(calls).toBe(1);
});

it('forces a fresh snapshot after a pending read for a command', async () => {
  const finish: Array<(n:number)=>void>=[];
  let calls=0;
  const task=createCoalescedRead(()=>{calls++;return new Promise<number>(r=>finish.push(r));});
  const first=task();
  const next=task(true);
  await Promise.resolve();
  expect(calls).toBe(1);
  finish[0](1);
  await first;
  await Promise.resolve();
  await Promise.resolve();
  expect(calls).toBe(2);
  finish[1](2);
  expect(await next).toBe(2);
});

it('can recover from a rejected pending read on the next forced refresh', async () => {
  let calls=0;
  const task=createCoalescedRead(async () => {
    calls++;
    if(calls===1) throw Error('temporary outage');
    return 10;
  });
  await expect(task()).rejects.toThrow('temporary outage');
  expect(await task(true)).toBe(10);
  expect(calls).toBe(2);
});
