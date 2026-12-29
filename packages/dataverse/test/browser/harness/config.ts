export type BrowserTestConfig = {
  entitySetName: string
  logicalName: string
  collectionNav: string
  altKeyAttribute?: string
  globalOptionSet?: string
  /**
   * Enables the destructive `provision` suite, which creates and deletes a
   * uniquely named custom table. Off by default.
   */
  allowProvisioning?: boolean
}

declare global {
  interface Window {
    __DV_TEST_CONFIG__?: Partial<BrowserTestConfig>
  }
}

const defaults: BrowserTestConfig = {
  entitySetName: "nnsyc200_test_tables",
  logicalName: "nnsyc200_test_table",
  collectionNav: "nnsyc200_test_table_Test_Lookup_nnsyc200_test_table",
  altKeyAttribute: "nnsyc200_alt_key",
  globalOptionSet: "nnsyc200_test_choice",
}

const paramMap: Record<string, keyof BrowserTestConfig> = {
  entity: "entitySetName",
  logical: "logicalName",
  nav: "collectionNav",
  altkey: "altKeyAttribute",
  optionset: "globalOptionSet",
  provision: "allowProvisioning",
}

export function loadConfig(): BrowserTestConfig {
  const params = new URLSearchParams(location.search)
  const overrides: Partial<BrowserTestConfig> = {}
  for (const [param, key] of Object.entries(paramMap) as Array<[string, keyof BrowserTestConfig]>) {
    const value = params.get(param)
    if (!value) continue
    if (key === "allowProvisioning") {
      overrides.allowProvisioning = value === "1" || value.toLowerCase() === "true"
    } else {
      ;(overrides as Record<string, unknown>)[key] = value
    }
  }
  return { ...defaults, ...(window.__DV_TEST_CONFIG__ ?? {}), ...overrides }
}
