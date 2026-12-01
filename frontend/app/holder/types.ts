import type { Credential } from "@/lib/credential";

export type PageView =
 fix/issue-996-benchmark-provenance
  | { kind: "list" }
  | { kind: "single"; cred: Credential }
  | { kind: "batch"; creds: Credential[] };

  { kind: "list" } | { kind: "single"; cred: Credential } | { kind: "batch"; creds: Credential[] };
 main

export type BulkAction = {
  type: "remove-selected" | "clear-expired";
  commitments: string[];
};
