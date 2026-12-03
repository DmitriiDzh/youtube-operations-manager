import assert from "node:assert/strict";
import test from "node:test";
import { authOptions } from "./auth";
import { getOpenDraftChannel, rawSqlClient, replaceDraftChannelRows, setOpenDraftChannel } from "./db";

// BL-287 review fix 8 (ADR 0079 §4: every sign-in closes an open draft -- kept, an owner-facing decision). Expected by hand from the
// finding: a database error while closing the draft must not fail the sign-in -- the jwt callback still returns the token (logged);
// when the database works, the sign-in closes the draft as before.

const OWNER = "owner-auth-open-draft";
const DRAFT = "ytmdraft-AuthAuthAuthAuthAuthAu";

async function setup() {
  await rawSqlClient.execute({ sql: "INSERT OR IGNORE INTO users (id, email) VALUES (?, 'a@example.invalid')", args: [OWNER] });
  await replaceDraftChannelRows([{ id: DRAFT, title: "Idea", createdAt: "2026-12-03T00:00:00.000Z", createdVia: "web_ui", createdOn: null, researchTopicId: null, titleUpdatedAt: null, deletedAt: null, boundChannelId: null, boundAt: null }]);
}

const signIn = (jwt: NonNullable<NonNullable<typeof authOptions.callbacks>["jwt"]>) =>
  jwt({ token: { sub: OWNER }, user: { id: OWNER, email: "a@example.invalid" }, account: null } as Parameters<typeof jwt>[0]);

test("a sign-in still closes the open draft when the database works", async () => {
  await setup();
  await setOpenDraftChannel(OWNER, DRAFT);
  const jwt = authOptions.callbacks?.jwt;
  assert.ok(jwt);
  const token = await signIn(jwt);
  assert.equal(token.sub, OWNER);
  assert.equal(await getOpenDraftChannel(OWNER), null);
});

test("negative: a database error while closing the draft does not fail the sign-in (the token is returned, the error logged)", async () => {
  await setup();
  const jwt = authOptions.callbacks?.jwt;
  assert.ok(jwt);
  const logged: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args);
  // The column the close writes is gone for a moment: the UPDATE fails the way a locked or broken database would.
  await rawSqlClient.execute("ALTER TABLE users RENAME COLUMN open_draft_id TO open_draft_id_hidden_for_test");
  try {
    const token = await signIn(jwt);
    assert.equal(token.sub, OWNER);
    assert.ok(logged.length >= 1, "the failure was logged");
  } finally {
    console.error = original;
    await rawSqlClient.execute("ALTER TABLE users RENAME COLUMN open_draft_id_hidden_for_test TO open_draft_id");
  }
});
