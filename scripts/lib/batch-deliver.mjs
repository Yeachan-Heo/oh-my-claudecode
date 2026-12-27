// The batch child waits for the answer about its line. An ack confirms the notice, since the line reached the output; a disconnect
// leaves it on the record for the next SessionStart. The wait is bounded by the budget, and the child's hard exit bounds it too.
export function batchDeliver(child, budgetMs, printed) {
  return new Promise((done) => {
    const end = () => {
      clearTimeout(bound);
      done();
    };
    const bound = setTimeout(end, budgetMs);
    if (!child.connected) return end();
    child.once('disconnect', end);
    child.once('exit', end);
    if (printed) child.send({ ack: true });
    else child.disconnect();
  });
}
