import { cronDue } from '../dispatcher/src/core.js';
const d = (s) => new Date(s);
const cases = [['*/5 * * * *','2026-12-19T13:05:00Z',true],['*/5 * * * *','2026-12-19T13:07:00Z',false],['0 13 * * *','2026-12-19T13:00:00Z',true],
['0 17 * * 1,3,5','2026-12-18T17:00:00Z',true],['0 17 * * 1,3,5','2026-12-19T17:00:00Z',false],['*/20 17-20 * * *','2026-12-19T20:40:00Z',true],
['*/20 17-20 * * *','2026-12-19T21:00:00Z',false],['5 14 1 * *','2027-01-01T14:05:00Z',true],['17 */2 * * *','2026-12-19T03:17:00Z',false],['17 */2 * * *','2026-12-19T04:17:00Z',true],['0 15 * * 1','2026-12-21T15:00:00Z',true]];
let bad=0; for (const [s,t,e] of cases){const r=cronDue(s,d(t)); if(r!==e){bad++;console.log('WRONG',s,t,r);}} console.log(bad?bad+' wrong':'all '+cases.length+' schedule checks right');
