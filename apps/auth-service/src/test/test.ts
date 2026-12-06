const PORT = process.env.PORT ?? "4001";
const ROOT = `http://localhost:${PORT}`;
const BASE = `${ROOT}/api/v1/auth`;

const suffix = Date.now();
const user = {
  username: `tushar_${suffix}`,
  email: `tushar_${suffix}@test.com`,
  password: "password123",
  fullName: "Tushar",
};

let passed = 0;
let failed = 0;

const check = (name: string, ok: boolean, extra?: unknown) => {
  if (ok) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failed++;
    console.log(`FAIL  ${name}`, extra ?? "");
  }
};

const post = (path: string, body?: unknown, cookie?: string) =>
  fetch(`${BASE}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

const getRefreshCookie = (res: Response) => {
  const raw = res.headers
    .getSetCookie()
    .find((c) => c.startsWith("refreshToken="));
  return raw?.split(";")[0];
};

const run = async () => {
  // health
  const health = await fetch(`${ROOT}/healthz`);
  check("healthz returns 200", health.status === 200);

  // signup
  const signup = await post("/signup", user);
  const signupBody: any = await signup.json();
  check("signup returns 201", signup.status === 201, signupBody);
  check("signup returns accessToken", !!signupBody.accessToken);
  check("signup sets refreshToken cookie", !!getRefreshCookie(signup));

  // signup duplicate
  const dup = await post("/signup", user);
  check("duplicate signup returns 400", dup.status === 400);

  // signup invalid input
  const invalid = await post("/signup", { username: "x", email: "bad" });
  check("invalid signup returns 400", invalid.status === 400);

  // signin by email
  const signinEmail = await post("/signin", {
    identifier: user.email,
    password: user.password,
  });
  const signinBody: any = await signinEmail.json();
  const refreshCookie = getRefreshCookie(signinEmail);
  check("signin by email returns 200", signinEmail.status === 200, signinBody);
  check("signin sets refreshToken cookie", !!refreshCookie);

  // signin by username
  const signinUsername = await post("/signin", {
    identifier: user.username,
    password: user.password,
  });
  check("signin by username returns 200", signinUsername.status === 200);

  // signin wrong password
  const wrongPass = await post("/signin", {
    identifier: user.username,
    password: "wrongpassword",
  });
  check("wrong password returns 401", wrongPass.status === 401);

  // signin unknown user
  const unknown = await post("/signin", {
    identifier: "nobody_here",
    password: "password123",
  });
  check("unknown user returns 401", unknown.status === 401);

  // me
  const me = await fetch(`${BASE}/me`, {
    headers: { Authorization: `Bearer ${signinBody.accessToken}` },
  });
  const meBody: any = await me.json();
  check("me returns 200", me.status === 200, meBody);
  check("me returns correct user", meBody.user?.email === user.email);

  // me without token
  const meNoToken = await fetch(`${BASE}/me`);
  check("me without token returns 401", meNoToken.status === 401);

  // me with garbage token
  const meBad = await fetch(`${BASE}/me`, {
    headers: { Authorization: "Bearer garbage.token.here" },
  });
  check("me with invalid token returns 401", meBad.status === 401);

  // refresh rotates the cookie
  const refresh = await post("/refresh", undefined, refreshCookie);
  const refreshBody: any = await refresh.json();
  const rotatedCookie = getRefreshCookie(refresh);
  check("refresh returns 200", refresh.status === 200, refreshBody);
  check("refresh returns new accessToken", !!refreshBody.accessToken);
  check(
    "refresh rotates the refreshToken cookie",
    !!rotatedCookie && rotatedCookie !== refreshCookie,
  );

  // the rotated cookie works once
  const refresh2 = await post("/refresh", undefined, rotatedCookie);
  const latestCookie = getRefreshCookie(refresh2);
  check("rotated cookie refreshes", refresh2.status === 200 && !!latestCookie);

  // refresh without cookie
  const refreshNone = await post("/refresh");
  check("refresh without cookie returns 401", refreshNone.status === 401);

  // refresh with access token in place of refresh token (wrong type)
  const refreshWrong = await post(
    "/refresh",
    undefined,
    `refreshToken=${signinBody.accessToken}`,
  );
  check("refresh with access token returns 401", refreshWrong.status === 401);

  // logout revokes the session server-side, not just the cookie
  const logout = await post("/logout", undefined, latestCookie);
  const cleared = logout.headers
    .getSetCookie()
    .some((c) => c.startsWith("refreshToken=;"));
  check("logout returns 200", logout.status === 200);
  check("logout clears refreshToken cookie", cleared);
  const afterLogout = await post("/refresh", undefined, latestCookie);
  check("refresh after logout returns 401", afterLogout.status === 401);

  // reuse detection: replaying a rotated token (after the grace window)
  // revokes the whole session, including the newest token
  const signin2 = await post("/signin", {
    identifier: user.email,
    password: user.password,
  });
  const first = getRefreshCookie(signin2);

  // two tabs refreshing with the same cookie at once: both succeed, one rotates
  const racers = await Promise.all([
    post("/refresh", undefined, first),
    post("/refresh", undefined, first),
  ]);
  const rotated = racers.map(getRefreshCookie).filter(Boolean);
  check(
    "concurrent refreshes both return 200",
    racers.every((r) => r.status === 200),
    racers.map((r) => r.status),
  );
  check("exactly one concurrent refresh rotates the cookie", rotated.length === 1);
  const second = rotated[0];

  console.log("      waiting 21s for the reuse grace window…");
  await new Promise((r) => setTimeout(r, 21_000));
  const replay = await post("/refresh", undefined, first);
  check("replaying a rotated token returns 401", replay.status === 401);
  const victim = await post("/refresh", undefined, second);
  check("replay revokes the newest token too", victim.status === 401);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
};

run().catch((err) => {
  console.error("Test run crashed:", err);
  process.exit(1);
});