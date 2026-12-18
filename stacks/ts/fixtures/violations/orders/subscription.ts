// BE-002 where SQL takes no bind parameters. A reasoned `// BE-002:` comment
// lets a person vouch for the statement; an empty one doesn't.
// `// expect: XXX` applies to the next line; `// expect-clean: XXX` means it must not fire there.
import type { Client } from "pg";

export async function subscribe(client: Client, primaryUrl: string): Promise<void> {
  const connection = client.escapeLiteral(primaryUrl);
  // BE-002: CREATE SUBSCRIPTION takes no bind parameters; the connection string is escaped with escapeLiteral.
  // expect-clean: BE-002
  await client.query(`CREATE SUBSCRIPTION catalog_sub CONNECTION ${connection} PUBLICATION catalog`);

  // BE-002:
  // expect: BE-002
  await client.query(`DROP SUBSCRIPTION IF EXISTS ${connection}`);

  // expect: BE-002
  await client.query(`ALTER SUBSCRIPTION catalog_sub CONNECTION ${connection}`);
}
