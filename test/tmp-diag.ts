import { SessionManager } from '../src/sequencer';
import { sessionStart, transfer, verdict } from './fixtures';

async function main() {
  const manager = new SessionManager();
  const start = sessionStart({
    rules: {
      version: 'V',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        {
          id: 'R',
          priority: 10,
          enabled: true,
          text: 'If the amount is 1000 or more, then hold it for the analysts as an account takeover, and keep checking the rest.',
        },
      ],
    },
  });
  await manager.submit(start);

  const held = await manager.submit(
    transfer({ seq: 2, amount: 3000, rail: 'INTERNAL', counterpartyAccountId: 'ACC-2' }),
  );
  console.log('HOLD body', JSON.stringify(held.body));

  const state = manager.get('S-TEST')!;
  console.log('balances after hold', JSON.stringify([...state.ledger.balances]));
  console.log(
    'holds',
    JSON.stringify([...state.ledger.holds].map(([k, v]) => [k, v.amount, v.internalTarget, v.resolved])),
  );

  const verdictReply = await manager.submit(verdict({ seq: 3, refSeq: 2, verdict: 'FRAUD' }));
  console.log('VERDICT body', JSON.stringify(verdictReply.body));
  console.log('balances after fraud', JSON.stringify([...state.ledger.balances]));
  console.log(
    'holds',
    JSON.stringify([...state.ledger.holds].map(([k, v]) => [k, v.amount, v.internalTarget, v.resolved])),
  );
}

void main();
