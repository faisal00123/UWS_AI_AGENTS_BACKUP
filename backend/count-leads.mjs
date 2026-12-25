import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("./data/uws.sqlite", { readOnly: true });
const row = db
  .prepare(
    `
  SELECT COUNT(*) AS total,
    SUM(email IS NOT NULL AND email <> '') AS with_email,
    SUM(website_url IS NOT NULL AND website_url <> '') AS with_website,
    SUM(phone_e164 IS NOT NULL OR phone_raw IS NOT NULL) AS with_phone
  FROM businesses
  WHERE merged_into_id IS NULL
`,
  )
  .get();
console.log(row);
