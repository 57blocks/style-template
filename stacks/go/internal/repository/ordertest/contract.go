// Package ordertest holds the contract helpers every stack's tests call for
// the operations in contracts/api/openapi.yaml: a statement counter on the
// database connection, seeding and request helpers, and the Assert* contracts
// (tooling/scripts/check-api-tests.mjs checks each operation's tests call theirs).
package ordertest

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"gopkg.in/yaml.v3"
)

// QueryCounter counts SQL statements sent to Postgres.
type QueryCounter struct{ n atomic.Int64 }

// TraceQueryStart implements pgx.QueryTracer.
func (c *QueryCounter) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	c.n.Add(1)
	return ctx
}

// TraceQueryEnd implements pgx.QueryTracer.
func (c *QueryCounter) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

// Count returns the statements sent since the last Reset.
func (c *QueryCounter) Count() int64 { return c.n.Load() }

// Reset sets the count to zero.
func (c *QueryCounter) Reset() { c.n.Store(0) }

// Open connects to dsn with every statement counted; Reset empties the tables.
func Open(t testing.TB, dsn string) (*sql.DB, *QueryCounter) {
	t.Helper()
	if dsn == "" {
		t.Fatal("BE-008/BE-009 tests need STYLE_TEST_DATABASE_URL (run `make db-up`)")
	}
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil {
		t.Fatalf("parse dsn: %v", err)
	}
	counter := &QueryCounter{}
	cfg.Tracer = counter
	db := stdlib.OpenDB(*cfg)
	t.Cleanup(func() { _ = db.Close() }) //nolint:errcheck // STY-004: test cleanup; nothing to do on a close error.
	return db, counter
}

// Reset empties the order tables.
func Reset(t testing.TB, db *sql.DB) {
	t.Helper()
	if _, err := db.ExecContext(context.Background(), `TRUNCATE order_items, orders RESTART IDENTITY CASCADE`); err != nil {
		t.Fatalf("reset: %v", err)
	}
}

// AssertQueryBudget proves a list operation has no N+1. It seeds 1
// row and then 10 rows, lists each time, and fails if the statement count grows
// with the number of rows or goes over budget. list returns how many rows it
// listed, so a test that lists nothing can't pass.
func AssertQueryBudget(t testing.TB, op string, budget int64, counter *QueryCounter, seed func(n int), list func() int) {
	t.Helper()
	measure := func(n int) int64 {
		seed(n)
		counter.Reset()
		if got := list(); got != n {
			t.Fatalf("BE-008: %s listed %d rows after seeding %d; the test doesn't exercise the list", op, got, n)
		}
		return counter.Count()
	}
	one, ten := measure(1), measure(10)
	if ten > one {
		t.Errorf("BE-008: %s sent %d statements for 10 rows and %d for 1: the count grows with the rows (N+1). Load related rows in one query (WHERE id = ANY($1)) or a join.", op, ten, one)
	}
	if one > budget {
		t.Errorf("BE-008: %s sent %d statements, over its budget of %d", op, one, budget)
	}
}

// AssertIdempotent proves a write operation can be retried safely.
// create performs the write with an idempotency key and returns the id of what
// it created; stored counts the rows stored for a key.
func AssertIdempotent(t testing.TB, op string, create func(key string) string, stored func(key string) int) {
	t.Helper()
	first, again := create("key-1"), create("key-1")
	if first != again {
		t.Errorf("BE-009: repeating %s with the same idempotency key created a second result (%s, then %s)", op, first, again)
	}
	if n := stored("key-1"); n != 1 {
		t.Errorf("BE-009: %s stored %d rows for one idempotency key, want 1", op, n)
	}
	if other := create("key-2"); other == first {
		t.Errorf("BE-009: %s returned the same result for a different key; the test doesn't exercise the write", op)
	}
}

// Response is what an endpoint test sends back to AssertIdempotentEndpoint:
// the HTTP status, and the order's id and status from the body.
type Response struct {
	Status      int
	ID          string
	OrderStatus string
}

// Body returns one of two different createOrder request bodies.
func Body(variant int) string { return fmt.Sprintf(`{"customerId": %d}`, variant+1) }

// ServeJSON sends POST path through h as caller (the X-User-Id header, left
// out when ""), with the Idempotency-Key header when key != "", and reads the
// "id" and "status" fields of the JSON response.
func ServeJSON(h http.Handler, path, caller, key, body string) Response {
	req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if caller != "" {
		req.Header.Set("X-User-Id", caller)
	}
	if key != "" {
		req.Header.Set("Idempotency-Key", key)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var out struct {
		ID     int64  `json:"id"`
		Status string `json:"status"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &out) //nolint:errcheck // STY-004: error responses have no id; callers check the status.
	return Response{Status: rec.Code, ID: strconv.FormatInt(out.ID, 10), OrderStatus: out.Status}
}

// Send makes one createOrder request as caller: key "" leaves the header
// out, variant picks the body (see Body).
type Send func(caller, key string, variant int) Response

// The callers the endpoint contract uses.
const (
	Alice = "alice"
	Bob   = "bob"
)

// AssertIdempotentEndpoint proves a write endpoint honours Idempotency-Key
// end to end, through the router, handler, service and repository: the header
// is required and passed through, a reused key with another body is 422,
// keys belong to their caller, and concurrent retries create one result.
func AssertIdempotentEndpoint(t testing.TB, op string, send Send, stored func(key string) int) {
	t.Helper()
	if r := send(Alice, "", 0); r.Status < 400 || r.Status > 499 {
		t.Errorf("BE-010: %s without an Idempotency-Key header returned %d, want 4xx", op, r.Status)
	}
	first, again := send(Alice, "http-key-1", 0), send(Alice, "http-key-1", 0)
	if first.Status >= 300 || again.Status >= 300 {
		t.Fatalf("BE-010: %s returned %d then %d, want 2xx", op, first.Status, again.Status)
	}
	if first.ID != again.ID {
		t.Errorf("BE-010: repeating %s with the same Idempotency-Key header created a second result (%s, then %s); is the header passed to the repository?", op, first.ID, again.ID)
	}
	if n := stored("http-key-1"); n != 1 {
		t.Errorf("BE-010: %s stored %d rows for the Idempotency-Key header's value, want 1", op, n)
	}
	if other := send(Alice, "http-key-2", 0); other.Status >= 300 || other.ID == first.ID {
		t.Errorf("BE-010: %s with a different Idempotency-Key returned %d with id %s (the first key's was %s), want 2xx with another result; the test doesn't exercise the write", op, other.Status, other.ID, first.ID)
	}
	assertBodyMismatch(t, op, send, stored, first)
	assertCallerScope(t, op, send, first)
	assertConcurrentRetries(t, op, send, stored)
}

// assertBodyMismatch reuses a key with a different body: that is a
// client bug, not a retry, and must be refused with 422 without touching the
// stored order. The original request must still return the original result.
func assertBodyMismatch(t testing.TB, op string, send Send, stored func(key string) int, first Response) {
	t.Helper()
	if r := send(Alice, "http-key-1", 1); r.Status != http.StatusUnprocessableEntity {
		t.Errorf("BE-012: %s with a reused Idempotency-Key and a different body returned %d, want 422; store a fingerprint of the request with the key and compare it", op, r.Status)
	}
	if n := stored("http-key-1"); n != 1 {
		t.Errorf("BE-012: %s with a reused Idempotency-Key and a different body left %d rows for the key, want 1", op, n)
	}
	if r := send(Alice, "http-key-1", 0); r.ID != first.ID {
		t.Errorf("BE-012: after a mismatched body, %s with the original body returned %s, want %s", op, r.ID, first.ID)
	}
}

// assertCallerScope sends Alice's key as Bob, with another body.
// Keys are chosen by clients, so two callers will collide: Bob must get his
// own new order, not Alice's order and not a 422 that reveals her key exists.
func assertCallerScope(t testing.TB, op string, send Send, alices Response) {
	t.Helper()
	bob := send(Bob, "http-key-1", 1)
	if bob.Status >= 300 {
		t.Errorf("BE-013: %s as another caller with an Idempotency-Key Alice used returned %d, want 2xx; scope keys to the caller", op, bob.Status)
		return
	}
	if bob.ID == alices.ID {
		t.Errorf("BE-013: %s as another caller with Alice's Idempotency-Key returned Alice's result %s; scope keys to the caller", op, bob.ID)
	}
	if again := send(Bob, "http-key-1", 1); again.ID != bob.ID {
		t.Errorf("BE-013: repeating %s as Bob created a second result (%s, then %s)", op, bob.ID, again.ID)
	}
}

// ConcurrentRetries is how many requests race with one key.
const ConcurrentRetries = 10

// assertConcurrentRetries sends the same request ConcurrentRetries times at
// once, as a client that retries on timeout would. Every request must
// succeed with the same result and exactly one row stored. A check-then-insert
// implementation passes the sequential checks above and fails here.
func assertConcurrentRetries(t testing.TB, op string, send Send, stored func(key string) int) {
	t.Helper()
	const key = "http-key-concurrent"
	results := make([]Response, ConcurrentRetries)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := range results {
		wg.Go(func() {
			<-start
			results[i] = send(Alice, key, 0)
		})
	}
	close(start)
	wg.Wait()
	failed, ids := []string{}, map[string]bool{}
	for _, r := range results {
		if r.Status >= 300 {
			failed = append(failed, fmt.Sprint(r.Status))
			continue
		}
		ids[r.ID] = true
	}
	if len(failed) > 0 {
		t.Errorf("BE-011: %d concurrent %s requests with one Idempotency-Key: %d failed (status %v). A retry racing the first request must get its result, not an error: use INSERT ... ON CONFLICT, not check-then-insert.", ConcurrentRetries, op, len(failed), failed)
	}
	if len(ids) > 1 {
		t.Errorf("BE-011: %d concurrent %s requests with one Idempotency-Key returned %d different results", ConcurrentRetries, op, len(ids))
	}
	if n := stored(key); n != 1 {
		t.Errorf("BE-011: %d concurrent %s requests with one Idempotency-Key stored %d rows, want 1", ConcurrentRetries, op, n)
	}
}

// AssertReplayReturnsStored proves a retried write answers with the order as
// it is stored now: the first request creates the order (201), setOrderStatus
// then changes the stored order's status, and the retry must show the new
// order status. A handler that builds the answer itself (order status "new")
// would hide what the order became.
func AssertReplayReturnsStored(t testing.TB, op string, send Send, setOrderStatus func(id, orderStatus string)) {
	t.Helper()
	const key, orderStatus = "http-key-replay", "shipped"
	first := send(Alice, key, 0)
	if first.Status != http.StatusCreated {
		t.Fatalf("BE-010: %s returned HTTP status %d, want 201; the test doesn't exercise the write", op, first.Status)
	}
	setOrderStatus(first.ID, orderStatus)
	if again := send(Alice, key, 0); again.ID != first.ID || again.OrderStatus != orderStatus {
		t.Errorf("BE-010: retrying %s returned order %s with order status %q, want order %s with its stored order status %q: answer a retry with the stored row", op, again.ID, again.OrderStatus, first.ID, orderStatus)
	}
}

// The single-flight probe is a test-only job for the single-flight helper's
// tests: ProbeJob takes advisory lock ProbeLock and deletes ProbeOwner's
// orders. It has its own lock id so it never collides with a real job.
const (
	ProbeLock  int64 = 7300001
	ProbeJob         = "single-flight probe"
	ProbeOwner       = "single-flight-probe"
)

// ProbeSeed returns AssertSingleFlight's seed for the probe: one order owned by ProbeOwner.
func ProbeSeed(t testing.TB, db *sql.DB) func() {
	return func() {
		if _, err := db.ExecContext(context.Background(), `INSERT INTO orders (status, owner_id) VALUES ('new', $1)`, ProbeOwner); err != nil {
			t.Fatalf("seed the probe's order: %v", err)
		}
	}
}

// ProbePending returns AssertSingleFlight's pending for the probe: how many
// of ProbeOwner's orders are left.
func ProbePending(t testing.TB, db *sql.DB) func() int {
	return func() int {
		var n int
		if err := db.QueryRowContext(context.Background(), `SELECT count(*) FROM orders WHERE owner_id = $1`, ProbeOwner).Scan(&n); err != nil {
			t.Fatalf("count the probe's orders: %v", err)
		}
		return n
	}
}

// AssertSingleFlight proves a scheduled job takes its advisory lock:
// while another session holds lockID, a run must skip and change nothing;
// with the lock free it must run; and after it finishes the lock must be free
// again. A run that leaves the lock on a pooled connection makes every later
// run, on every instance, skip forever. seed stores one row for the job to
// process, pending counts the rows it hasn't processed, run runs the job once.
func AssertSingleFlight(t testing.TB, job string, db *sql.DB, lockID int64, seed func(), pending func() int, run func() bool) {
	t.Helper()
	seed()
	assertSkipsWhileHeld(t, job, db, lockID, pending, run)
	if !run() {
		t.Errorf("BE-015: %s skipped with its lock free", job)
	}
	if n := pending(); n != 0 {
		t.Errorf("BE-015: %s ran but left %d rows of 1 unprocessed", job, n)
	}
	// Ask pg_locks, not pg_try_advisory_lock: advisory locks are re-entrant
	// within a session, so a try from the pool can land on the very session
	// that leaked the lock and succeed. A bigint lock id is stored as
	// classid (high 32 bits) and objid (low 32 bits).
	var holders int
	if err := db.QueryRowContext(context.Background(), `SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND granted
		AND ((classid::bigint << 32) | objid::bigint) = $1`, lockID).Scan(&holders); err != nil {
		t.Fatalf("pg_locks: %v", err)
	}
	if holders > 0 {
		t.Errorf("BE-015: %s finished but its advisory lock %d is still held by %d session(s): every later run would skip. Unlock on the same connection, even on error", job, lockID, holders)
	}
}

// assertSkipsWhileHeld holds lockID on another session, as another instance
// would, runs the job, and releases the lock again: the run must skip and
// leave the seeded row alone.
func assertSkipsWhileHeld(t testing.TB, job string, db *sql.DB, lockID int64, pending func() int, run func() bool) {
	t.Helper()
	ctx := context.Background()
	other, err := db.Conn(ctx)
	if err != nil {
		t.Fatalf("conn: %v", err)
	}
	var locked bool
	if err := other.QueryRowContext(ctx, `SELECT pg_try_advisory_lock($1)`, lockID).Scan(&locked); err != nil {
		t.Fatalf("try lock: %v", err)
	}
	if !locked {
		t.Fatalf("BE-015: lock %d was already held before %s ran", lockID, job)
	}
	if run() {
		t.Errorf("BE-015: %s ran while another instance held its advisory lock %d; take pg_try_advisory_lock first and skip when it's taken", job, lockID)
	}
	if n := pending(); n != 1 {
		t.Errorf("BE-015: %s changed data while another instance held its lock (%d rows left of 1)", job, n)
	}
	var released bool
	if err := other.QueryRowContext(ctx, `SELECT pg_advisory_unlock($1)`, lockID).Scan(&released); err != nil || !released {
		t.Fatalf("release the other session's lock %d: released %v, err %v", lockID, released, err)
	}
	if err := other.Close(); err != nil {
		t.Fatalf("close the other session: %v", err)
	}
}

// PageResponse is one list response, as AssertPageBounds sees it. Keys are
// the rows' keys (an id or a code) as text, and NextAfter the cursor as text,
// so integer and string cursors page the same way.
type PageResponse struct {
	Status    int
	Keys      []string
	NextAfter *string
}

// GetPage sends GET path?query through h as caller and reads {items: [{id}], nextAfter}.
func GetPage(h http.Handler, path, caller, query string) PageResponse {
	return GetPageAs(h, path, query, "id", map[string]string{"X-User-Id": caller})
}

// GetPageAs sends GET path?query through h with headers and reads
// {items: [{<key>}], nextAfter}.
func GetPageAs(h http.Handler, path, query, key string, headers map[string]string) PageResponse {
	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, path+"?"+query, nil)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var out struct {
		Items     []map[string]json.RawMessage `json:"items"`
		NextAfter json.RawMessage              `json:"nextAfter"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &out) //nolint:errcheck // STY-004: error responses have no items; callers check the status.
	r := PageResponse{Status: rec.Code}
	if next, ok := rawText(out.NextAfter); ok {
		r.NextAfter = &next
	}
	for _, it := range out.Items {
		k, _ := rawText(it[key])
		r.Keys = append(r.Keys, k)
	}
	return r
}

// rawText is a JSON string or number as text; false for null or absent.
func rawText(raw json.RawMessage) (string, bool) {
	if len(raw) == 0 || string(raw) == "null" {
		return "", false
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s, true
	}
	return string(raw), true
}

// AssertPageBounds proves a list endpoint is paged. With more rows than the
// maximum page: no limit returns the default page size; limit=max returns
// max; limit above max, zero, negative or not a number, a cursor that can't
// be one (after=-1) are a 4xx (not silently "everything"); and following
// nextAfter with limit=max visits every row exactly once and ends. seed(n)
// stores n rows; get(query) sends the request.
func AssertPageBounds(t testing.TB, op string, maxSize, defaultSize int, seed func(n int), get func(query string) PageResponse) {
	t.Helper()
	total := maxSize + 50
	seed(total)
	if r := get(""); r.Status != http.StatusOK || len(r.Keys) != defaultSize {
		t.Errorf("BE-016: %s without limit returned %d with %d rows, want 200 with the default page of %d; never return the whole table by default", op, r.Status, len(r.Keys), defaultSize)
	}
	if r := get(fmt.Sprintf("limit=%d", maxSize)); r.Status != http.StatusOK || len(r.Keys) != maxSize {
		t.Errorf("BE-016: %s with limit=%d returned %d with %d rows, want 200 with %d", op, maxSize, r.Status, len(r.Keys), maxSize)
	}
	for _, q := range []string{fmt.Sprintf("limit=%d", maxSize+1), "limit=0", "limit=-1", "limit=abc", "after=-1"} {
		if r := get(q); r.Status < 400 || r.Status > 499 {
			t.Errorf("BE-016: %s with %s returned %d with %d rows, want 4xx; reject a page outside 1..%d", op, q, r.Status, len(r.Keys), maxSize)
		}
	}
	assertCursorWalk(t, op, maxSize, total, get)
}

// assertCursorWalk follows nextAfter with limit=maxSize: every row exactly once,
// and the walk ends.
func assertCursorWalk(t testing.TB, op string, maxSize, total int, get func(query string) PageResponse) {
	t.Helper()
	seen := map[string]bool{}
	query := fmt.Sprintf("limit=%d", maxSize)
	for range total/maxSize + 2 {
		r := get(query)
		if r.Status != http.StatusOK {
			t.Errorf("BE-016: %s with %s returned %d while paging", op, query, r.Status)
			return
		}
		if dup, ok := firstSeen(seen, r.Keys); ok {
			t.Errorf("BE-016: paging %s returned row %s twice; the cursor must move past every row", op, dup)
			return
		}
		if r.NextAfter == nil {
			break
		}
		query = fmt.Sprintf("limit=%d&after=%s", maxSize, url.QueryEscape(*r.NextAfter))
	}
	if len(seen) != total {
		t.Errorf("BE-016: following nextAfter through %s visited %d of %d rows", op, len(seen), total)
	}
}

// firstSeen adds ids to seen and returns the first one already in it.
func firstSeen(seen map[string]bool, keys []string) (string, bool) {
	for _, k := range keys {
		if seen[k] {
			return k, true
		}
		seen[k] = true
	}
	return "", false
}

// SeedRegions replaces the regions tree with n regions a region admin covering
// SeedRoot sees: SeedRoot itself and n-1 children of it.
func SeedRegions(t testing.TB, db *sql.DB, n int) {
	t.Helper()
	ctx := context.Background()
	if _, err := db.ExecContext(ctx, `TRUNCATE payments, order_items, orders, regions`); err != nil {
		t.Fatalf("seed regions: %v", err)
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO regions (code, parent) VALUES ($1, NULL)`, SeedRoot); err != nil {
		t.Fatalf("seed regions: %v", err)
	}
	if _, err := db.ExecContext(ctx,
		`INSERT INTO regions (code, parent) SELECT $2 || '-' || lpad(i::text, 4, '0'), $2 FROM generate_series(1, $1 - 1) AS i`,
		n, SeedRoot); err != nil {
		t.Fatalf("seed regions: %v", err)
	}
}

// SeedRoot is the region SeedRegions puts the others under.
const SeedRoot = "pg"

// SeedOrders empties the order tables and stores n of Alice's orders without items.
func SeedOrders(t testing.TB, db *sql.DB, n int) {
	t.Helper()
	Reset(t, db)
	if _, err := db.ExecContext(context.Background(), `INSERT INTO orders (status, owner_id) SELECT 'new', $2 FROM generate_series(1, $1)`, n, Alice); err != nil {
		t.Fatalf("seed: %v", err)
	}
}

// Route is one route a router serves.
type Route struct {
	Method string
	Path   string
}

var pathParam = regexp.MustCompile(`\{[^}]+\}|:[A-Za-z_]+`)

// normalizePath turns /orders/:id and /orders/{id} into /orders/{}.
func normalizePath(p string) string { return pathParam.ReplaceAllString(p, "{}") }

type specDoc struct {
	Security []map[string]any                `yaml:"security"`
	Paths    map[string]map[string]yaml.Node `yaml:"paths"`
}

// specOp is what the coverage checks need from one spec operation.
type specOp struct {
	Protected bool     // needs a caller
	Roles     []string // x-roles
}

// specOperations reads contracts/api/openapi.yaml: "METHOD /path" → its security and roles.
func specOperations(t testing.TB, specFile string) map[string]specOp {
	t.Helper()
	raw, err := os.ReadFile(specFile)
	if err != nil {
		t.Fatalf("read spec: %v", err)
	}
	var doc specDoc
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("parse spec: %v", err)
	}
	ops := map[string]specOp{}
	for p, methods := range doc.Paths {
		for m, node := range methods {
			var op struct {
				Roles []string `yaml:"x-roles"`
			}
			if err := node.Decode(&op); err != nil {
				t.Fatalf("parse %s %s: %v", m, p, err)
			}
			ops[strings.ToUpper(m)+" "+normalizePath(p)] = specOp{Protected: needsCaller(t, doc.Security, node), Roles: op.Roles}
		}
	}
	return ops
}

// needsCaller resolves an operation's security: its own, else the global one.
func needsCaller(t testing.TB, global []map[string]any, node yaml.Node) bool {
	t.Helper()
	var op struct {
		Security *[]map[string]any `yaml:"security"`
	}
	if err := node.Decode(&op); err != nil {
		t.Fatalf("parse operation: %v", err)
	}
	if op.Security != nil {
		return len(*op.Security) > 0
	}
	return len(global) > 0
}

// AssertRouteCoverage proves the router serves only what the spec lists, and
// guards it: every served route must be an operation in specFile (an
// undocumented route is an unaudited one), every operation must be served,
// and every operation that needs a caller must answer an anonymous request
// with 401. routes is what the router really registered (gin's Routes());
// anonymous sends a request without credentials and returns the status.
func AssertRouteCoverage(t testing.TB, specFile string, routes []Route, anonymous func(method, path string) int) {
	t.Helper()
	ops := specOperations(t, specFile)
	served := map[string]bool{}
	for _, r := range routes {
		served[r.Method+" "+normalizePath(r.Path)] = true
		checkServedRoute(t, specFile, ops, r, anonymous)
	}
	for key := range ops {
		if !served[key] {
			t.Errorf("BE-017: %s is in %s but the router doesn't serve it", key, specFile)
		}
	}
}

// checkServedRoute checks one served route against the spec and the auth middleware.
func checkServedRoute(t testing.TB, specFile string, ops map[string]specOp, r Route, anonymous func(method, path string) int) {
	t.Helper()
	key := r.Method + " " + normalizePath(r.Path)
	op, inSpec := ops[key]
	protected := op.Protected
	if !inSpec {
		t.Errorf("BE-017: %s is served but is not in %s: document it, with its security, or remove it", key, specFile)
	}
	if inSpec && !protected {
		return
	}
	if status := anonymous(r.Method, pathParam.ReplaceAllString(r.Path, "1")); status != http.StatusUnauthorized {
		t.Errorf("BE-017: %s %s answered an anonymous request with %d, want 401; register it behind the auth middleware", r.Method, r.Path, status)
	}
}

// AssertOwnerScoped proves an operation never shows one caller another's data.
// Alice creates a resource; she must see it; Bob must not, and his
// answer for her id must be the same as for an id that doesn't exist, so he
// can't learn that it does. create makes a resource as caller and returns its
// id; probe makes the request as caller about id and returns the status and
// whether the response contains that resource.
func AssertOwnerScoped(t testing.TB, op string, create func(caller string) string, probe func(caller, id string) (int, bool)) {
	t.Helper()
	id := create(Alice)
	if status, sees := probe(Alice, id); status >= 300 || !sees {
		t.Errorf("BE-018: %s as the owner returned %d without her resource %s; the test doesn't exercise the operation", op, status, id)
	}
	bobStatus, bobSees := probe(Bob, id)
	if bobSees {
		t.Errorf("BE-018: %s as another caller returned the owner's resource %s; filter by the caller", op, id)
	}
	if missing, _ := probe(Bob, "999999999"); bobStatus != missing {
		t.Errorf("BE-018: %s as another caller answered %d for the owner's id but %d for a missing one: the difference tells him the id exists; answer both the same (404)", op, bobStatus, missing)
	}
}

// AssertRoleCoverage proves every route enforces exactly the roles the spec
// lists in x-roles. For each served, protected operation, an
// authenticated caller with no roles must get 403 when x-roles is non-empty
// and must not get 403 when it is empty (the code requires a role the spec
// doesn't list); a caller with the listed roles must not get 401 or 403.
// authed sends method path as an authenticated caller holding roles.
func AssertRoleCoverage(t testing.TB, specFile string, routes []Route, authed func(method, path string, roles []string) int) {
	t.Helper()
	ops := specOperations(t, specFile)
	for _, r := range routes {
		if op, ok := ops[r.Method+" "+normalizePath(r.Path)]; ok && op.Protected {
			checkRoles(t, r, op.Roles, authed)
		}
	}
}

// checkRoles checks one protected route against its x-roles.
func checkRoles(t testing.TB, r Route, roles []string, authed func(method, path string, roles []string) int) {
	t.Helper()
	path := pathParam.ReplaceAllString(r.Path, "1")
	without := authed(r.Method, path, nil)
	switch {
	case len(roles) > 0 && without != http.StatusForbidden:
		t.Errorf("BE-019: %s %s requires %v but a caller without them got %d, want 403; enforce the role on the route", r.Method, r.Path, roles, without)
	case len(roles) == 0 && without == http.StatusForbidden:
		t.Errorf("BE-019: %s %s refused a caller with 403 though its x-roles is empty: list the role in the spec or drop the check", r.Method, r.Path)
	}
	if with := authed(r.Method, path, roles); with == http.StatusUnauthorized || with == http.StatusForbidden {
		t.Errorf("BE-019: %s %s refused a caller holding %v with %d", r.Method, r.Path, roles, with)
	}
}

// AssertRowScoped proves an operation shows only rows whose scope attribute
// lies in the caller's scope: one of the caller's values, or below
// one of them in the hierarchy (the regions table: eu → eu-west, eu-central;
// us → us-east). A row in eu-west must be visible to a caller scoped to
// eu-west, to eu (its parent), and to [us, eu-west] (any of several, not just
// the first). It must stay hidden from eu-central (a sibling), us, an unknown
// region, and a caller with no scope at all, and a row in eu from a caller
// scoped to eu-west (scope reaches down, never up); hidden answers must equal
// the answer for a row that doesn't exist. create stores a row in a region and
// returns its id; probe asks for id as a caller with scopes (nil = none).
func AssertRowScoped(t testing.TB, op string, create func(region string) string, probe func(scopes []string, id string) (int, bool)) {
	t.Helper()
	row := create("eu-west")
	for _, c := range []struct {
		scopes []string
		why    string
	}{
		{[]string{"eu-west"}, "the row's own region"},
		{[]string{"eu"}, "the parent region: a scope includes its sub-regions"},
		{[]string{"us", "eu-west"}, "several regions: check every one, not just the first"},
	} {
		if status, sees := probe(c.scopes, row); status >= 300 || !sees {
			t.Errorf("BE-020: %s hid row %s (region eu-west) from a caller scoped to %v (%s); got %d", op, row, c.scopes, c.why, status)
		}
	}
	for _, c := range []struct {
		scopes []string
		id     string
		why    string
	}{
		{[]string{"eu-central"}, row, "a sibling region"},
		{[]string{"us"}, row, "another region"},
		{[]string{"eu-west-9"}, row, "an unknown region"},
		{nil, row, "no scope at all: a missing claim must mean nothing, not everything"},
		{[]string{"eu-west"}, create("eu"), "a sub-region of the row's region: scope reaches down, never up"},
	} {
		status, sees := probe(c.scopes, c.id)
		if sees {
			t.Errorf("BE-020: %s showed row %s to a caller scoped to %v (%s)", op, c.id, c.scopes, c.why)
		}
		if missing, _ := probe(c.scopes, "999999999"); status != missing {
			t.Errorf("BE-020: %s answered a caller scoped to %v %d for row %s but %d for a missing one: the difference reveals the row", op, c.scopes, status, c.id, missing)
		}
	}
}

// ResetRegions restores the seed regions tree (migration V9) now and when t
// ends, so tests that change the tree don't leak into others.
func ResetRegions(t testing.TB, db *sql.DB) {
	t.Helper()
	reset := func() {
		ctx := context.Background()
		for _, q := range []string{
			// orders reference regions (orders_region_fkey), so they go too.
			`TRUNCATE payments, order_items, orders, regions`,
			`INSERT INTO regions (code, parent) VALUES ('eu', NULL), ('us', NULL)`,
			`INSERT INTO regions (code, parent) VALUES ('eu-west', 'eu'), ('eu-central', 'eu'), ('us-east', 'us')`,
		} {
			if _, err := db.ExecContext(ctx, q); err != nil {
				t.Fatalf("reset regions: %v", err)
			}
		}
	}
	reset()
	t.Cleanup(reset)
}

// RegionAPI is what the region contracts need from a stack: Send makes a
// request (method PUT or DELETE, body "" for none) as a region admin covering
// scopes and returns the status; Parent reads a region's parent from the
// database ("" and false if it doesn't exist); AddOrder files an order in region.
type RegionAPI struct {
	Send     func(method, code, body string, scopes []string) int
	Parent   func(code string) (string, bool)
	AddOrder func(region string)
}

func parentBody(parent string) string { return fmt.Sprintf(`{"parent": %q}`, parent) }

// AssertTreeIntegrity proves writes keep the tree a tree, as an
// admin covering eu: moving a region under its own descendant, or under
// itself, is 409 and changes nothing; deleting a region with sub-regions, or
// with orders, is 409 and changes nothing.
func AssertTreeIntegrity(t testing.TB, putOp, deleteOp string, api RegionAPI) {
	t.Helper()
	eu := []string{"eu"}
	if s := api.Send(http.MethodPut, "eu-west-a", parentBody("eu-west"), eu); s != http.StatusCreated {
		t.Fatalf("BE-021: %s of eu-west-a under eu-west returned %d, want 201; the test can't set up its tree", putOp, s)
	}
	assertNoCycles(t, putOp, api, eu)
	assertNoDeletingUsed(t, deleteOp, api, eu)
}

// assertNoCycles: moving a region under its own child, or itself, is 409.
func assertNoCycles(t testing.TB, putOp string, api RegionAPI, eu []string) {
	t.Helper()
	for _, c := range []struct{ code, parent, was, why string }{
		{"eu-west", "eu-west-a", "eu", "under its own child"},
		{"eu-west-a", "eu-west-a", "eu-west", "under itself"},
	} {
		if s := api.Send(http.MethodPut, c.code, parentBody(c.parent), eu); s != http.StatusConflict {
			t.Errorf("BE-021: %s moving %s %s returned %d, want 409: a region can't be its own ancestor", putOp, c.code, c.why, s)
		}
		if p, _ := api.Parent(c.code); p != c.was {
			t.Errorf("BE-021: the refused %s moved %s to %q anyway", putOp, c.code, p)
		}
	}
}

// assertNoDeletingUsed: deleting a region with sub-regions or orders is 409.
func assertNoDeletingUsed(t testing.TB, deleteOp string, api RegionAPI, eu []string) {
	t.Helper()
	if s := api.Send(http.MethodDelete, "eu-west", "", eu); s != http.StatusConflict {
		t.Errorf("BE-021: %s of eu-west, which has a sub-region, returned %d, want 409", deleteOp, s)
	}
	api.AddOrder("eu-west-a")
	if s := api.Send(http.MethodDelete, "eu-west-a", "", eu); s != http.StatusConflict {
		t.Errorf("BE-021: %s of eu-west-a, which has an order, returned %d, want 409", deleteOp, s)
	}
	for _, code := range []string{"eu-west", "eu-west-a"} {
		if _, ok := api.Parent(code); !ok {
			t.Errorf("BE-021: the refused %s deleted %s anyway", deleteOp, code)
		}
	}
}

// AssertScopedWrites proves a region admin writes only strictly below the
// regions they cover, as an admin covering eu-west: creating under
// eu-west works; creating under a sibling or under the covered region's
// parent, moving the covered region itself, moving a region out of the
// subtree, deleting the covered region or another subtree's region, and any
// write by a caller covering nothing, are all 404 (the same as a region that
// doesn't exist) and change nothing.
func AssertScopedWrites(t testing.TB, putOp, deleteOp string, api RegionAPI) {
	t.Helper()
	west := []string{"eu-west"}
	if s := api.Send(http.MethodPut, "eu-west-b", parentBody("eu-west"), west); s >= 300 {
		t.Fatalf("BE-022: %s of eu-west-b under eu-west by its admin returned %d; the test doesn't exercise the write", putOp, s)
	}
	for _, c := range []struct {
		method, code, parent string
		scopes               []string
		wantParent           string // "" = must not exist
		why                  string
	}{
		{http.MethodPut, "eu-central-b", "eu-central", west, "", "creating under a sibling region"},
		{http.MethodPut, "eu-x", "eu", west, "", "creating under the covered region's parent"},
		{http.MethodPut, "eu-west", "eu-central", west, "eu", "moving the covered region itself"},
		{http.MethodPut, "eu-west-b", "eu-central", west, "eu-west", "moving a region out of the subtree"},
		{http.MethodDelete, "eu-west", "", west, "eu", "deleting the covered region itself"},
		{http.MethodDelete, "us-east", "", west, "us", "deleting another subtree's region"},
		{http.MethodPut, "eu-west-c", "eu-west", nil, "", "a caller covering no region"},
	} {
		op, body := deleteOp, ""
		if c.method == http.MethodPut {
			op, body = putOp, parentBody(c.parent)
		}
		if s := api.Send(c.method, c.code, body, c.scopes); s != http.StatusNotFound {
			t.Errorf("BE-022: %s of %s by a caller covering %v (%s) returned %d, want 404", op, c.code, c.scopes, c.why, s)
		}
		if p, ok := api.Parent(c.code); p != c.wantParent || ok != (c.wantParent != "") {
			t.Errorf("BE-022: the refused %s of %s (%s) changed the tree: parent now %q (exists %v)", op, c.code, c.why, p, ok)
		}
	}
}

// AssertNaturallyIdempotent proves a PUT and a DELETE can be repeated:
// the same PUT twice gives one region with the same parent (201, then 200),
// and a DELETE repeated after it succeeded is 404, not an error, with the
// region still gone.
func AssertNaturallyIdempotent(t testing.TB, putOp, deleteOp string, api RegionAPI) {
	t.Helper()
	eu := []string{"eu"}
	first := api.Send(http.MethodPut, "eu-west-n", parentBody("eu-west"), eu)
	again := api.Send(http.MethodPut, "eu-west-n", parentBody("eu-west"), eu)
	if first != http.StatusCreated || again != http.StatusOK {
		t.Errorf("BE-023: repeating %s returned %d then %d, want 201 then 200", putOp, first, again)
	}
	if p, ok := api.Parent("eu-west-n"); !ok || p != "eu-west" {
		t.Errorf("BE-023: after repeating %s, eu-west-n has parent %q (exists %v), want eu-west", putOp, p, ok)
	}
	d1 := api.Send(http.MethodDelete, "eu-west-n", "", eu)
	d2 := api.Send(http.MethodDelete, "eu-west-n", "", eu)
	if d1 != http.StatusNoContent || d2 != http.StatusNotFound {
		t.Errorf("BE-023: repeating %s returned %d then %d, want 204 then 404", deleteOp, d1, d2)
	}
	if _, ok := api.Parent("eu-west-n"); ok {
		t.Errorf("BE-023: eu-west-n still exists after %s", deleteOp)
	}
}

// race runs every request at the same moment and returns their statuses.
func race(reqs ...func() int) []int {
	out := make([]int, len(reqs))
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i, r := range reqs {
		wg.Go(func() {
			<-start
			out[i] = r()
		})
	}
	close(start)
	wg.Wait()
	return out
}

// reachesRoot reports whether walking up from code ends at a top-level
// region within a few steps; a cycle never does.
func reachesRoot(api RegionAPI, code string) bool {
	for range 10 {
		p, ok := api.Parent(code)
		if !ok {
			return false
		}
		if p == "" {
			return true
		}
		code = p
	}
	return false
}

// AssertConcurrentTreeWrites proves racing writes can't break the tree,
// as an admin covering eu, over a few rounds: two regions are moved
// under each other at the same moment (at most one may succeed, and no cycle
// may remain), and a region is deleted while a child is created under it (no
// orphan, no 5xx: the losing request gets 404 or 409). Each write's checks are
// only true if nobody changes the tree between the check and the write.
func AssertConcurrentTreeWrites(t testing.TB, putOp, deleteOp string, api RegionAPI) {
	t.Helper()
	for i := range 3 {
		statuses := raceMoves(t, putOp, api, i)
		statuses = append(statuses, raceDeleteAndCreate(t, putOp, deleteOp, api, i)...)
		for _, s := range statuses {
			if s >= 500 {
				t.Errorf("BE-024: racing tree writes answered %v; a lost race is 404 or 409, never 5xx", statuses)
				break
			}
		}
	}
}

// raceMoves moves a under b and b under a at the same moment.
func raceMoves(t testing.TB, putOp string, api RegionAPI, i int) []int {
	t.Helper()
	eu := []string{"eu"}
	a, b := fmt.Sprintf("eu-west-r%da", i), fmt.Sprintf("eu-west-r%db", i)
	api.Send(http.MethodPut, a, parentBody("eu-west"), eu)
	api.Send(http.MethodPut, b, parentBody("eu-west"), eu)
	got := race(
		func() int { return api.Send(http.MethodPut, a, parentBody(b), eu) },
		func() int { return api.Send(http.MethodPut, b, parentBody(a), eu) },
	)
	if got[0] < 300 && got[1] < 300 {
		t.Errorf("BE-024: racing %s of %s under %s and %s under %s both succeeded (%v); check and write inside one tree lock", putOp, a, b, b, a, got)
	}
	if !reachesRoot(api, a) || !reachesRoot(api, b) {
		t.Errorf("BE-024: racing %s left a cycle between %s and %s", putOp, a, b)
	}
	return got
}

// raceDeleteAndCreate deletes c while creating a child under it.
func raceDeleteAndCreate(t testing.TB, putOp, deleteOp string, api RegionAPI, i int) []int {
	t.Helper()
	eu := []string{"eu"}
	c, child := fmt.Sprintf("eu-west-r%dc", i), fmt.Sprintf("eu-west-r%dc1", i)
	api.Send(http.MethodPut, c, parentBody("eu-west"), eu)
	got := race(
		func() int { return api.Send(http.MethodDelete, c, "", eu) },
		func() int { return api.Send(http.MethodPut, child, parentBody(c), eu) },
	)
	if _, ok := api.Parent(child); ok && !reachesRoot(api, child) {
		t.Errorf("BE-024: racing %s and %s left %s orphaned", deleteOp, putOp, child)
	}
	return got
}

// RootAPI is what AssertRootRegionWrites needs beyond RegionAPI: Put and
// Delete send PUT or DELETE /admin/root-regions/{code} as a region-root-admin
// and return the status.
type RootAPI struct {
	Put    func(code string) int
	Delete func(code string) int
}

// AssertRootRegionWrites proves creating and deleting top-level regions keeps
// the tree valid. Creating a root is 201, repeating it 200 with nothing
// changed; deleting an empty root is 204, then 404. A code that
// exists under a parent is 409 on create and stays where it is; deleting a
// sub-region through the root endpoint is 404 and deletes nothing; deleting a
// root with sub-regions or orders is 409. An invalid code is 400.
// Racing a root creation against a region admin creating the same code, two
// root creations, and a root deletion against a child being created under it,
// each end with one region, created once, no orphan and no 5xx.
func AssertRootRegionWrites(t testing.TB, putOp, deleteOp string, roots RootAPI, api RegionAPI) {
	t.Helper()
	putRoot := roots.Put
	if s := putRoot("apac"); s != http.StatusCreated {
		t.Fatalf("BE-023: %s of a new root apac returned %d, want 201", putOp, s)
	}
	if s := putRoot("apac"); s != http.StatusOK {
		t.Errorf("BE-023: repeating %s of apac returned %d, want 200: a repeat changes nothing", putOp, s)
	}
	if p, ok := api.Parent("apac"); !ok || p != "" {
		t.Errorf("BE-023: after %s apac has parent %q (exists %v), want a top-level region", putOp, p, ok)
	}
	if s := putRoot("eu-west"); s != http.StatusConflict {
		t.Errorf("BE-021: %s of eu-west, which exists under eu, returned %d, want 409: create-only, never move a region to the top", putOp, s)
	}
	if p, _ := api.Parent("eu-west"); p != "eu" {
		t.Errorf("BE-021: the refused %s moved eu-west to parent %q", putOp, p)
	}
	if s := putRoot("Not_A_Code"); s != http.StatusBadRequest {
		t.Errorf("%s of an invalid code returned %d, want 400", putOp, s)
	}
	assertRootDeletes(t, deleteOp, roots, api)
	for i := range 3 {
		raceRoot(t, putOp, putRoot, api, i)
		raceRootDelete(t, deleteOp, roots, api, i)
	}
}

// assertRootDeletes checks deleteOp's answers for an empty root, a repeat, a
// root in use and a sub-region.
func assertRootDeletes(t testing.TB, deleteOp string, roots RootAPI, api RegionAPI) {
	t.Helper()
	if s := roots.Delete("apac"); s != http.StatusNoContent {
		t.Errorf("BE-023: %s of the empty root apac returned %d, want 204", deleteOp, s)
	}
	if s := roots.Delete("apac"); s != http.StatusNotFound {
		t.Errorf("BE-023: repeating %s of apac returned %d, want 404", deleteOp, s)
	}
	roots.Put("ap-o")
	api.AddOrder("ap-o")
	for _, c := range []struct{ code, why string }{{"eu", "it has sub-regions"}, {"ap-o", "it has orders"}} {
		if s := roots.Delete(c.code); s != http.StatusConflict {
			t.Errorf("BE-021: %s of %s returned %d, want 409: %s", deleteOp, c.code, s, c.why)
		}
		if _, ok := api.Parent(c.code); !ok {
			t.Errorf("BE-021: the refused %s deleted %s anyway", deleteOp, c.code)
		}
	}
	if s := roots.Delete("us-east"); s != http.StatusNotFound {
		t.Errorf("BE-021: %s of us-east, a sub-region, returned %d, want 404: the root endpoint deletes only top-level regions", deleteOp, s)
	}
	if _, ok := api.Parent("us-east"); !ok {
		t.Errorf("BE-021: %s deleted the sub-region us-east", deleteOp)
	}
}

// raceRootDelete deletes a root while a region admin covering it creates a child under it.
func raceRootDelete(t testing.TB, deleteOp string, roots RootAPI, api RegionAPI, i int) {
	t.Helper()
	root, child := fmt.Sprintf("ap-d%d", i), fmt.Sprintf("ap-d%d-c", i)
	roots.Put(root)
	got := race(
		func() int { return roots.Delete(root) },
		func() int { return api.Send(http.MethodPut, child, parentBody(root), []string{root}) },
	)
	if _, ok := api.Parent(child); ok && !reachesRoot(api, child) {
		t.Errorf("BE-024: racing %s of %s and creating %s under it left %s orphaned", deleteOp, root, child, child)
	}
	for _, s := range got {
		if s >= 500 {
			t.Errorf("BE-024: racing %s answered %v; a lost race is 404 or 409, never 5xx", deleteOp, got)
			return
		}
	}
}

// raceRoot races a root creation against a child creation of the same code,
// and two root creations of one code.
func raceRoot(t testing.TB, op string, putRoot func(code string) int, api RegionAPI, i int) {
	t.Helper()
	code, twin := fmt.Sprintf("ap-r%d", i), fmt.Sprintf("ap-t%d", i)
	got := race(
		func() int { return putRoot(code) },
		func() int { return api.Send(http.MethodPut, code, parentBody("eu"), []string{"eu"}) },
	)
	got = append(got, race(func() int { return putRoot(twin) }, func() int { return putRoot(twin) })...)
	if created := countStatus(got[:2], http.StatusCreated); created != 1 {
		t.Errorf("BE-024: racing %s and putRegion of %s created it %d times (%v), want once", op, code, created, got[:2])
	}
	if created := countStatus(got[2:], http.StatusCreated); created != 1 {
		t.Errorf("BE-024: racing %s of %s against itself created it %d times (%v), want once, then 200", op, twin, created, got[2:])
	}
	for _, s := range got {
		if s >= 500 {
			t.Errorf("BE-024: racing %s answered %v; a lost race is 200, 404 or 409, never 5xx", op, got)
			return
		}
	}
}

// countStatus counts the statuses equal to want.
func countStatus(statuses []int, want int) int {
	n := 0
	for _, s := range statuses {
		if s == want {
			n++
		}
	}
	return n
}

// AssertScopedFilter proves a hierarchy filter on a row-scoped list narrows
// the caller's scope and never widens it, on the seed tree (eu →
// eu-west, eu-central; us → us-east). create adds a region under a parent and
// returns its code; list sends the request as a caller covering scopes (nil =
// none) with query. With param=<region> the list holds exactly that region's
// direct sub-regions that the caller may see: no grandchildren, no siblings
// outside the scope, nothing under a region outside it (answered exactly like
// a region that doesn't exist), nothing for a caller without scope. An invalid
// value is a 4xx, and paging through a filtered list visits each row once.
func AssertScopedFilter(t testing.TB, op, param string, create func(parent string) string, list func(scopes []string, query string) PageResponse) {
	t.Helper()
	child := create("eu-west")
	create(child) // a grandchild of eu-west, which the filter must leave out
	q := func(v string) string { return param + "=" + url.QueryEscape(v) + "&limit=100" }
	eu, west := []string{"eu"}, []string{"eu-west"}
	if got := list(eu, q("eu-west")); !slices.Equal(got.Keys, []string{child}) {
		t.Errorf("%s with %s=eu-west returned %v, want only its direct sub-region [%s]", op, param, got.Keys, child)
	}
	for _, c := range []struct {
		scopes []string
		value  string
		want   []string
		why    string
	}{
		{west, "eu", []string{"eu-west"}, "a sibling outside the caller's scope (eu-central) must stay hidden"},
		{west, "us", nil, "the children of a region outside the scope"},
		{nil, "eu", nil, "a caller without scope sees nothing, filtered or not"},
	} {
		got := list(c.scopes, q(c.value))
		if got.Status != http.StatusOK || !slices.Equal(got.Keys, c.want) {
			t.Errorf("BE-020: %s with %s=%s as a caller covering %v returned %d %v, want 200 %v: %s", op, param, c.value, c.scopes, got.Status, got.Keys, c.want, c.why)
		}
	}
	if hidden, missing := list(west, q("us")), list(west, q("zz-none")); hidden.Status != missing.Status {
		t.Errorf("BE-020: %s answered %d for %s=us (outside the scope) but %d for a region that doesn't exist: the difference reveals it", op, hidden.Status, param, missing.Status)
	}
	if got := list(eu, param+"=Not_A_Code"); got.Status < 400 || got.Status > 499 {
		t.Errorf("%s with an invalid %s returned %d, want 4xx", op, param, got.Status)
	}
	assertFilteredWalk(t, op, param, list)
}

// assertFilteredWalk pages through eu's children one at a time.
func assertFilteredWalk(t testing.TB, op, param string, list func(scopes []string, query string) PageResponse) {
	t.Helper()
	var seen []string
	query := param + "=eu&limit=1"
	for range 5 {
		r := list([]string{"eu"}, query)
		seen = append(seen, r.Keys...)
		if r.NextAfter == nil {
			break
		}
		query = param + "=eu&limit=1&after=" + url.QueryEscape(*r.NextAfter)
	}
	if !slices.Equal(seen, []string{"eu-central", "eu-west"}) {
		t.Errorf("BE-016: paging %s with %s=eu one row at a time visited %v, want [eu-central eu-west]: the cursor must keep the filter", op, param, seen)
	}
}

// AssertDepthFilter proves a depth filter on a row-scoped list counts levels
// from the caller's covered regions and never widens the scope, on
// the seed tree (eu → eu-west, eu-central; us → us-east) with a child and a
// grandchild added under eu-west. depth=0 is the covered regions; each step
// adds one level below them; a caller covering eu-west never sees its parent
// or siblings, however deep; a region under two covered regions is listed
// once; a caller without scope sees nothing. A negative, too large or
// non-integer depth, or depth with parent, is a 4xx; paging keeps the filter.
func AssertDepthFilter(t testing.TB, op, param string, create func(parent string) string, list func(scopes []string, query string) PageResponse) {
	t.Helper()
	child := create("eu-west")
	grandchild := create(child)
	q := func(d int) string { return fmt.Sprintf("%s=%d&limit=100", param, d) }
	eu, west := []string{"eu"}, []string{"eu-west"}
	for _, c := range []struct {
		scopes []string
		depth  int
		want   []string
		tag    string
		why    string
	}{
		// The scope cases first, as in the other stacks, where the first failure stops the test.
		{west, 1, []string{"eu-west", child}, "BE-020: ", "depth counts down from the covered region; its parent and siblings stay hidden"},
		{west, 10, []string{"eu-west", child, grandchild}, "BE-020: ", "however deep, never above or beside the covered region"},
		{[]string{"eu", "eu-west"}, 1, []string{"eu", "eu-central", "eu-west", child}, "BE-020: ", "a region under two covered regions is listed once, at its nearest depth"},
		{nil, 5, nil, "BE-020: ", "a caller without scope sees nothing, filtered or not"},
		{eu, 0, []string{"eu"}, "", "depth 0 is the covered regions themselves"},
		{eu, 1, []string{"eu", "eu-central", "eu-west"}, "", "one level below eu"},
		{eu, 2, []string{"eu", "eu-central", "eu-west", child}, "", "two levels below eu"},
		{eu, 3, []string{"eu", "eu-central", "eu-west", child, grandchild}, "", "three levels below eu"},
		{[]string{"eu-west", "us"}, 0, []string{"eu-west", "us"}, "", "every covered region is a starting point"},
	} {
		got := list(c.scopes, q(c.depth))
		if got.Status != http.StatusOK || !slices.Equal(got.Keys, c.want) {
			t.Errorf("%s%s with %s=%d as a caller covering %v returned %d %v, want 200 %v: %s", c.tag, op, param, c.depth, c.scopes, got.Status, got.Keys, c.want, c.why)
		}
	}
	for _, bad := range []string{param + "=-1", param + "=11", param + "=abc", param + "=1&parent=eu"} {
		if got := list(eu, bad); got.Status < 400 || got.Status > 499 {
			t.Errorf("%s with %s returned %d, want 4xx", op, bad, got.Status)
		}
	}
	assertDepthWalk(t, op, param, list)
}

// assertDepthWalk pages through eu's depth-1 list one row at a time.
func assertDepthWalk(t testing.TB, op, param string, list func(scopes []string, query string) PageResponse) {
	t.Helper()
	eu := []string{"eu"}
	var seen []string
	query := param + "=1&limit=1"
	for range 6 {
		r := list(eu, query)
		seen = append(seen, r.Keys...)
		if r.NextAfter == nil {
			break
		}
		query = param + "=1&limit=1&after=" + url.QueryEscape(*r.NextAfter)
	}
	if !slices.Equal(seen, []string{"eu", "eu-central", "eu-west"}) {
		t.Errorf("BE-016: paging %s with %s=1 one row at a time visited %v, want [eu eu-central eu-west]: the cursor must keep the filter", op, param, seen)
	}
}

// regionRow is a region as AssertSortedPaging orders it; parent is "" at the top.
type regionRow struct{ code, parent string }

// sortedCodes orders rows the way listRegions' sort does: by code, or by
// parent then code; a leading "-" reverses the whole order.
func sortedCodes(rows []regionRow, sort string) []string {
	out := slices.Clone(rows)
	desc := strings.HasPrefix(sort, "-")
	byParent := strings.TrimPrefix(sort, "-") == "parent"
	slices.SortFunc(out, func(a, b regionRow) int {
		c := strings.Compare(a.code, b.code)
		if byParent {
			c = cmp.Or(strings.Compare(a.parent, b.parent), c)
		}
		if desc {
			return -c
		}
		return c
	})
	codes := make([]string, len(out))
	for i, r := range out {
		codes[i] = r.code
	}
	return codes
}

// AssertSortedPaging proves every order of a sortable list pages correctly,
// on the seed tree with two children added under eu-west (so the
// parent order has ties to break), as a caller covering eu and us. Each of
// code, -code, parent and -parent returns the rows in that order, and
// following nextAfter two rows at a time visits the same rows in the same
// order, each once: the cursor must carry the sort key and compare in the
// sort's direction. No sort means code. An unknown sort, a cursor that isn't
// one, and a cursor from another order are 4xx. Sorting never shows a caller
// covering eu-west more than its subtree, checked first.
func AssertSortedPaging(t testing.TB, op, param string, create func(parent string) string, list func(scopes []string, query string) PageResponse) {
	t.Helper()
	a, b := create("eu-west"), create("eu-west")
	rows := []regionRow{{"eu", ""}, {"eu-central", "eu"}, {"eu-west", "eu"}, {"us", ""}, {"us-east", "us"}, {a, "eu-west"}, {b, "eu-west"}}
	west := []regionRow{{"eu-west", "eu"}, {a, "eu-west"}, {b, "eu-west"}}
	if got, want := list([]string{"eu-west"}, param+"=-parent&limit=100"), sortedCodes(west, "-parent"); !slices.Equal(got.Keys, want) {
		t.Errorf("BE-020: %s with %s=-parent as a caller covering [eu-west] returned %v, want %v: sorting must not widen the scope", op, param, got.Keys, want)
	}
	both := []string{"eu", "us"}
	for _, sort := range []string{"code", "-code", "parent", "-parent"} {
		want := sortedCodes(rows, sort)
		if got := list(both, param+"="+sort+"&limit=100"); !slices.Equal(got.Keys, want) {
			t.Errorf("BE-016: %s with %s=%s returned %v, want %v", op, param, sort, got.Keys, want)
		}
		if got := walkSorted(list, both, param+"="+sort); !slices.Equal(got, want) {
			t.Errorf("BE-016: paging %s with %s=%s two rows at a time visited %v, want %v: the cursor must carry the sort key and compare in the sort's direction", op, param, sort, got, want)
		}
	}
	if got := list(both, "limit=100"); !slices.Equal(got.Keys, sortedCodes(rows, "code")) {
		t.Errorf("BE-016: %s without %s returned %v, want code order", op, param, got.Keys)
	}
	assertSortRefusals(t, op, param, list)
}

// walkSorted follows nextAfter two rows at a time and returns the codes seen.
func walkSorted(list func(scopes []string, query string) PageResponse, scopes []string, base string) []string {
	var seen []string
	query := base + "&limit=2"
	for range 10 {
		r := list(scopes, query)
		seen = append(seen, r.Keys...)
		if r.NextAfter == nil {
			break
		}
		query = base + "&limit=2&after=" + url.QueryEscape(*r.NextAfter)
	}
	return seen
}

// assertSortRefusals: an unknown sort, a cursor that isn't one, and a cursor
// from another order are 4xx.
func assertSortRefusals(t testing.TB, op, param string, list func(scopes []string, query string) PageResponse) {
	t.Helper()
	both := []string{"eu", "us"}
	first := list(both, param+"=-code&limit=2")
	if first.NextAfter == nil {
		t.Fatalf("BE-016: %s with %s=-code&limit=2 returned no nextAfter; the test needs a second page", op, param)
	}
	for _, q := range []string{param + "=name", param + "=code&after=not-a-cursor", param + "=code&limit=2&after=" + url.QueryEscape(*first.NextAfter)} {
		if got := list(both, q); got.Status < 400 || got.Status > 499 {
			t.Errorf("BE-016: %s with %s returned %d, want 4xx: a cursor works only with the order that issued it", op, q, got.Status)
		}
	}
}

// AssertSearchFilter proves a keyword search matches literally and stays in
// scope, on the seed tree with two children added under eu-west, as a caller
// covering eu and us. First the scope: a caller covering eu-west
// searching "eu" sees only eu-west and its children, and a caller without
// scope nothing. Then the literal match: "_", "%", "e_" and a
// backslash match no code, because none contains them; a search built with
// LIKE '%' || q || '%' would treat them as wildcards and match everything.
// Then the plain behaviour: substrings, case ignored, a keyword over 30
// characters or an empty one is a 4xx, and paging keeps the search.
func AssertSearchFilter(t testing.TB, op, param string, create func(parent string) string, list func(scopes []string, query string) PageResponse) {
	t.Helper()
	a, b := create("eu-west"), create("eu-west")
	both := []string{"eu", "us"}
	q := func(v string) string { return param + "=" + url.QueryEscape(v) + "&limit=100" }
	check := func(tag string, scopes []string, keyword string, want []string, why string) {
		t.Helper()
		if got := list(scopes, q(keyword)); got.Status != http.StatusOK || !slices.Equal(got.Keys, want) {
			t.Errorf("%s%s with %s=%q as a caller covering %v returned %d %v, want 200 %v: %s", tag, op, param, keyword, scopes, got.Status, got.Keys, want, why)
		}
	}
	check("BE-020: ", []string{"eu-west"}, "eu", []string{"eu-west", a, b}, "a search stays inside the caller's subtree")
	check("BE-020: ", nil, "eu", nil, "a caller without scope finds nothing")
	for _, k := range []string{"_", "%", "e_", `\`} {
		check("BE-025: ", both, k, nil, "no code contains it; the keyword must match literally, not as a LIKE pattern")
	}
	check("", both, "west", []string{"eu-west", a, b}, "a substring of the code")
	check("", both, "EAST", []string{"us-east"}, "case is ignored")
	check("", both, "zzz", nil, "nothing matches")
	for _, bad := range []string{param + "=" + strings.Repeat("a", 31), param + "="} {
		if got := list(both, bad); got.Status < 400 || got.Status > 499 {
			t.Errorf("%s with %s returned %d, want 4xx: a keyword is 1 to 30 characters", op, bad, got.Status)
		}
	}
	want := []string{"eu", "eu-central", "eu-west", a, b}
	if got := walkSorted(list, both, param+"=eu"); !slices.Equal(got, want) {
		t.Errorf("BE-016: paging %s with %s=eu two rows at a time visited %v, want %v: the cursor must keep the search", op, param, got, want)
	}
}

// Sent is one response as AssertNaturalKeyDedup sees it: the status and the
// id of the resource in the body ("" when there is none).
type Sent struct {
	Status int
	ID     string
}

// AssertNaturalKeyDedup proves a POST deduplicated on a natural key (a field
// of the request, x-natural-key) can be repeated safely. send(key,
// variant) posts the request with that key; variant 0 and 1 differ in a field
// other than the key. stored(key) counts the rows with that key. The first
// request creates (201); the same request again returns the same resource
// (200), nothing new stored; the key with another body is refused (409 or
// 422) and changes nothing; ConcurrentRetries concurrent first requests with
// a new key create it once, all answer 2xx with the same id; another key is
// another resource (201).
func AssertNaturalKeyDedup(t testing.TB, op string, send func(key string, variant int) Sent, stored func(key string) int) {
	t.Helper()
	first := send("nk-1", 0)
	if first.Status != http.StatusCreated || first.ID == "" {
		t.Fatalf("BE-023: %s with a new key returned %d %q, want 201 with an id; the test doesn't exercise the write", op, first.Status, first.ID)
	}
	if again := send("nk-1", 0); again.Status != http.StatusOK || again.ID != first.ID {
		t.Errorf("BE-023: repeating %s returned %d with id %q, want 200 with the same id %q: a repeat is the same resource, not an error or a new one", op, again.Status, again.ID, first.ID)
	}
	if other := send("nk-1", 1); other.Status != http.StatusConflict && other.Status != http.StatusUnprocessableEntity {
		t.Errorf("BE-023: %s with a used key and another body returned %d, want 409 or 422: the key already names a different resource", op, other.Status)
	}
	if n := stored("nk-1"); n != 1 {
		t.Errorf("BE-023: after repeats of %s, %d rows have the key, want 1", op, n)
	}
	assertConcurrentDedup(t, op, send, stored)
	if next := send("nk-3", 0); next.Status != http.StatusCreated || next.ID == first.ID {
		t.Errorf("BE-023: %s with another key returned %d with id %q (the first key's was %q), want 201 with a new resource", op, next.Status, next.ID, first.ID)
	}
}

// assertConcurrentDedup sends ConcurrentRetries first requests with one new key at once.
func assertConcurrentDedup(t testing.TB, op string, send func(key string, variant int) Sent, stored func(key string) int) {
	t.Helper()
	got := make([]Sent, ConcurrentRetries)
	reqs := make([]func() int, len(got))
	for i := range reqs {
		reqs[i] = func() int { got[i] = send("nk-2", 0); return got[i].Status }
	}
	statuses := race(reqs...)
	for _, r := range got {
		if r.Status != http.StatusCreated && r.Status != http.StatusOK || r.ID != got[0].ID {
			t.Errorf("BE-023: %d concurrent %s with one key answered %v; want 2xx and one id: a lost race returns the winner's resource", ConcurrentRetries, op, got)
			return
		}
	}
	if created, n := countStatus(statuses, http.StatusCreated), stored("nk-2"); created != 1 || n != 1 {
		t.Errorf("BE-023: %d concurrent %s with one key created %d and stored %d rows, want 1 and 1", ConcurrentRetries, op, created, n)
	}
}
