import { isDeniedPath } from "./policy/guard.js";

export function editablePath(file, workspace) {
    return workspace.editable_roots.some(root => file.startsWith(root))
        && !isDeniedPath(file, workspace.denied_paths);
}

// Keep score types separate: BM25 and cross-encoder values have different scales.
export function selectContext({ lexical, reranked }, workspace, strategy = "hybrid") {
    if (!["lexical","sie","hybrid"].includes(strategy)) throw new Error("Unknown retrieval strategy.");
    const scored = new Map(reranked.status === "ok" ? reranked.candidates.map(c => [c.id,c]) : []);
    const all = lexical.results.map(c => ({
        ...c, lexical_rank:c.rank, lexical_score:c.score, sie_rank:scored.get(c.id)?.rank ?? null,
        sie_score:scored.get(c.id)?.sie_score ?? null, line_end:c.line_start + c.snippet.split("\n").length - 1
    }));
    const allowed = c => editablePath(c.path, workspace);
    const editable = all.filter(allowed);
    const sie = scored.size ? [...editable].sort((a,b) => a.sie_rank-b.sie_rank) : editable;
    const hybrid = [...new Set([...editable.slice(0,3),...sie,...editable])];
    const lists = {lexical:editable, sie, hybrid};
    return {
        selected:lists[strategy].slice(0,12).map((c,i) => ({...c, rank:i+1})),
        alternatives:Object.fromEntries(Object.entries(lists).map(([name,list]) =>
            [name, name !== "lexical" && !scored.size ? null : list.slice(0,12).map(c=>c.path)])),
        excluded:(lexical.rawPaths ?? all.map(c=>c.path)).filter(file=>!editablePath(file,workspace))
            .map(path=>({path,reason:"read-only"}))
    };
}
