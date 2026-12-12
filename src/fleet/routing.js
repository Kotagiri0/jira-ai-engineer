import { templates } from "./profiles.js";
import { matchingKeywords } from "./ui/keywords.js";

export const defaultJevModel = "~typesafe/jev-latest";

function describe(node) {
    const profile = node.profile ?? templates[node.template];
    return [profile.name, profile.description, profile.keywords.join(", "),
        `Tools: ${node.tools.join(", ")}`, `Agent: ${node.agent}`].filter(Boolean).join(" · ");
}

export async function chooseNode(ticket, nodes, { key, model = defaultJevModel, fetcher = fetch } = {}) {
    if (!nodes.length) return { method: "waiting", reason: "No connected node has the required tools and an eligible account." };
    if (nodes.length === 1) return fallback(ticket, nodes);
    if (key) {
        try {
            const criteria = Object.fromEntries(nodes.slice(0, 100).map(node => [node.id, describe(node)]));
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

export function fallback(ticket, nodes, prefix = "") {
    if (nodes.length === 1) return { method: "eligible", nodeId: nodes[0].id, reason: "Only eligible node." };
    const text = [ticket.title, ticket.description, ...(ticket.labels ?? [])].join(" ");
    // Eligible candidates already arrive in increasing load order. Prefer the
    // most specific custom match and keep that order when scores tie.
    let best;
    for (const candidate of nodes) {
        if (Object.hasOwn(templates, candidate.template)) continue;
        const matches = matchingKeywords(candidate.profile.keywords, text);
        if (matches.length > (best?.matches.length ?? 0)) best = { candidate, matches };
    }
    if (best) return {
        method: "rules", nodeId: best.candidate.id,
        reason: `${prefix}Matched ${best.candidate.profile.name} on ${best.matches.join(", ")}.`
    };
    const template = ["mobile", "web"].find(name => matchingKeywords(templates[name].keywords, text).length) ?? "general";
    const node = nodes.find(candidate => candidate.template === template);
    return node
        ? { method: "rules", nodeId: node.id, reason: `${prefix}Matched the ${templates[template].name} profile.` }
        : { method: "review", reason: `${prefix}No matching profile. Choose a node manually.` };
}
