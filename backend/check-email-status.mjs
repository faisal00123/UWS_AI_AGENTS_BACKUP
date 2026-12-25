import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("./data/uws.sqlite", { readOnly: true });
console.log(
  db
    .prepare(
      `
  SELECT email_outreach_status, COUNT(*) AS c
  FROM businesses
  WHERE merged_into_id IS NULL
  GROUP BY email_outreach_status
`,
    )
    .all(),
);
console.log(
  db
    .prepare(
      `
  SELECT COUNT(*) AS ready_to_email
  FROM businesses
  WHERE merged_into_id IS NULL
    AND email IS NOT NULL AND email <> ''
    AND email_outreach_status = 'not_sent'
`,
    )
    .get(),
);
s;
