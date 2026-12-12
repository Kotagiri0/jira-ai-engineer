// Shared by the template preview and the panel's fallback router. Keywords are
// literal phrases, including punctuation in names such as C++ and Node.js.
export function matchingKeywords(keywords, text) {
    const normalized = text.toLowerCase().replace(/\s+/g, " ");
    return keywords.filter(word => {
        const literal = word.toLowerCase().replace(/\s+/g, " ").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`(?:^|[^\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])`, "u").test(normalized);
    });
}
