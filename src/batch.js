// Stop dispatching as soon as a shared account fails. Preserve completed
// and in-flight work, plus an explicit record for every unstarted ticket.
export async function runBatch(tickets, concurrency, measure, checkpoint = () => {}) {
    const results = new Array(tickets.length);
    let next = 0, halt = null;
    async function worker() {
        while (!halt && next < tickets.length) {
            const index = next++;
            const ticket = tickets[index];
            try {
                results[index] = await measure(ticket);
            } catch (error) {
                const {pr,base,target} = ticket;
                results[index] = {pr,base,target,error:error.message};
            }
            const failure = results[index].verification?.provider_failure;
            if (!halt && ([401,402,403].includes(failure?.status) || failure?.kind === "missing_credentials")) {
                halt = {pr:ticket.pr, status:failure.status, kind:failure.kind};
                for (; next < tickets.length; next++) {
                    const {pr,base,target} = tickets[next];
                    results[next] = {pr,base,target,skipped:halt};
                }
            }
            checkpoint(results[index],results.filter(Boolean));
        }
    }
    await Promise.all(Array.from({length:Math.min(concurrency,tickets.length)},worker));
    return {results,halt};
}
