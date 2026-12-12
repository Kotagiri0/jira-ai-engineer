import { templates } from "./profiles.js";

export const defaultJevModel = "~typesafe/jev-latest";

const profiles = {
    mobile: /\b(android|ios|react native|expo|mobile|gradle|kotlin|swift)\b/i,
    web: /\b(browser|chromium|frontend|css|html|react|playwright|ui)\b/i
};

export async function chooseNode(ticket, nodes, { key, model = defaultJevModel, fetcher = fetch } = {}) {
    if (!nodes.length) return { method: "waiting", reason: "No connected node has the required tools and an eligible account." };
    if (nodes.length === 1) return { method: "eligible", nodeId: nodes[0].id, reason: "Only eligible node." };
    if (key) {
        try {
            const criteria = Object.fromEntries(nodes.slice(0, 100).map(node => [
                node.id, `${templates[node.template].name}. Tools: ${node.tools.join(", ")}. Agent: ${node.agent}.`
            ]));
            criteria.review = "None of the nodes is a good match for the ticket.";
            const response = await fetcher("https://openrouter.ai/api/alpha/decisions", {
                method: "POST",
                headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
                body: JSON.stringify({
                    model,
                    state: { title: ticket.title, description: ticket.description.slice(0, 6000), labels: ticket.labels },
                    questions: {
                        node: { type: "choice", instructions: "Choose the best equipped node for the engineering ticket.", criteria }
                    }
                }),
                redirect: "error",
                signal: AbortSignal.timeout(8000)
            });
            if (!response.ok) throw new Error("Classifier unavailable");
            const answer = (await response.json()).answers?.node;
            if (answer?.type === "choice" && answer.choice !== "review" && Object.hasOwn(criteria, answer.choice)
                && typeof answer.confidence === "number" && answer.confidence >= 0.65 && answer.confidence <= 1
                && answer.probabilities?.[answer.choice] >= 0.65 && answer.probabilities[answer.choice] <= 1) {
                return { method: "jev", nodeId: answer.choice, confidence: answer.confidence, reason: "Jev matched the ticket to this node." };
            }
            return { method: "review", reason: "Jev found no confident match. Choose a node manually." };
        } catch {
            return fallback(ticket, nodes, "Jev unavailable. ");
        }
    }
    return fallback(ticket, nodes);
}

function fallback(ticket, nodes, prefix = "") {
    const text = [ticket.title, ticket.description, ...ticket.labels].join(" ");
    const template = Object.keys(profiles).find(name => profiles[name].test(text)) ?? "general";
    const node = nodes.find(candidate => candidate.template === template);
    return node
        ? { method: "rules", nodeId: node.id, reason: `${prefix}Matched the ${templates[template].name} profile.` }
        : { method: "review", reason: `${prefix}No matching profile. Choose a node manually.` };
}
