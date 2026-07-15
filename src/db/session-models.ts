/**
 * Merge scanner-observed models with models recorded by complementary
 * ingestion paths. Scanner models come first so their order follows the
 * first turn on which each model appeared; existing session values follow in
 * their original order so hook/OTEL-only observations are not discarded.
 */
export function mergeSessionModels(
  scannerModels: ReadonlyArray<string | null | undefined>,
  existingModels: ReadonlyArray<string | null | undefined>,
): string | null {
  const ordered = new Set<string>();

  for (const value of [...scannerModels, ...existingModels]) {
    if (value == null) continue;
    for (const part of value.split(",")) {
      const model = part.trim();
      if (model.length > 0) ordered.add(model);
    }
  }

  return ordered.size > 0 ? [...ordered].join(",") : null;
}
