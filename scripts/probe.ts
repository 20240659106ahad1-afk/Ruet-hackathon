import { compileRule } from '../src/compiler';

const texts = [
  "Decline it as an account takeover and freeze the account when three things come together: the customer's latest SIM swap was 60 minutes ago or less, it's a transfer to a payee this customer has never paid before, and either the amount is at least 50000 Taka or this account already made at least 1 outgoing payment (a transfer, MFS cash-out, card payment or bill payment) in the 10 minutes before this one. Once that matches, don't check any further rules.",
];

for (const [i, text] of texts.entries()) {
  console.log(`\n=== RULE ${i + 1} ===`);
  try {
    const rule = compileRule({ id: `R${i}`, priority: 10, enabled: true, text });
    console.log(JSON.stringify({ when: rule.when, then: rule.then, stop: rule.stop }, null, 2));
  } catch (e) {
    console.log('COMPILE ERROR:', (e as Error).message);
  }
}
