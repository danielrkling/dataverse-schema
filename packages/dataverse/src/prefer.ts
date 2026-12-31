/**
 * A single Prefer value — either a raw string or a structured object
 * for annotations and page size.
 *
 * @example
 * // String form
 * const options: PreferOption[] = ["return=representation", "odata.track-changes"];
 *
 * @example
 * // Object form for annotations
 * const options: PreferOption[] = [{ annotations: "*" }];
 *
 * @example
 * // Object form for page size
 * const options: PreferOption[] = [{ maxPageSize: 500 }];
 */
export type PreferOption =
    | "return=representation"
    | "respond-async"
    | "odata.track-changes"
    | { annotations: "*" | string[] }
    | { maxPageSize: number };

export function resolvePrefer(prefer: PreferOption[] = []): string {
    return prefer
        .map((p) => {
            if (typeof p === "string") return p;
            if ("annotations" in p) {
                const v = Array.isArray(p.annotations) ? p.annotations.join(",") : p.annotations;
                return `odata.include-annotations="${v}"`;
            }
            if ("maxPageSize" in p) return `odata.maxpagesize=${p.maxPageSize}`;
            return "";
        })
        .filter(Boolean)
        .join(",");
}

/** Merges per-operation preferences with the client defaults without duplicates. */
export function mergePrefer(
    defaults: PreferOption[] = [],
    required: string[] = [],
    excluded: string[] = [],
): string {
    const keyOf = (value: string) => value.split("=")[0]!.trim().toLowerCase();
    const replaced = new Set([...required, ...excluded].map(keyOf));
    const merged = resolvePrefer(defaults)
        .split(",")
        .map((value) => value.trim())
        .filter((value) => value && !replaced.has(keyOf(value)));
    merged.push(...required);
    return merged.join(",");
}
