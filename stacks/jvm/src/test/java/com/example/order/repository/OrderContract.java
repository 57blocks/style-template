package com.example.order.repository;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Function;
import java.util.function.IntConsumer;
import java.util.function.IntSupplier;
import java.util.function.ToIntFunction;
import javax.sql.DataSource;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

/**
 * BE-008 / BE-009 test helpers. tooling/scripts/check-api-tests.mjs checks every list and write
 * operation in contracts/api/openapi.yaml calls them.
 */
public final class OrderContract {
    private OrderContract() {}

    /** Counts SQL statements prepared on connections from the wrapped data source. */
    public static final class Counted {
        public final JdbcClient jdbc;
        /** The uncounted data source, for jobs that pin their own connection. */
        public final DataSource dataSource;
        public final AtomicInteger count = new AtomicInteger();
        /** The data source jdbc uses: every statement on it adds to count. */
        public final DataSource counted;

        Counted(DataSource real) {
            this.dataSource = real;
            DataSource counting = (DataSource) Proxy.newProxyInstance(
                    DataSource.class.getClassLoader(), new Class<?>[] {DataSource.class}, (p, m, a) -> {
                        Object result = m.invoke(real, a);
                        return m.getName().equals("getConnection") ? countingConnection((Connection) result) : result;
                    });
            this.counted = counting;
            this.jdbc = JdbcClient.create(counting);
        }

        private Connection countingConnection(Connection real) {
            return (Connection) Proxy.newProxyInstance(
                    Connection.class.getClassLoader(), new Class<?>[] {Connection.class}, (p, m, a) -> {
                        if (m.getName().startsWith("prepare") || m.getName().equals("createStatement")) {
                            count.incrementAndGet();
                        }
                        return m.invoke(real, a);
                    });
        }
    }

    public static Counted open() {
        String url = System.getenv("STYLE_TEST_JDBC_URL");
        if (url == null || url.isEmpty()) {
            throw new IllegalStateException("BE-008/BE-009 tests need STYLE_TEST_JDBC_URL (run `make db-up`)");
        }
        return new Counted(new DriverManagerDataSource(url, "postgres", "postgres"));
    }

    public static void reset(JdbcClient jdbc) {
        jdbc.sql("TRUNCATE order_items, orders RESTART IDENTITY CASCADE").update();
    }

    /** Fails if {@code op} sends more statements for 10 rows than for 1 (N+1), or more than budget. */
    public static void assertQueryBudget(String op, int budget, AtomicInteger counter, IntConsumer seed, IntSupplier list) {
        Function<Integer, Integer> measure = n -> {
            seed.accept(n);
            counter.set(0);
            int listed = list.getAsInt();
            assertEquals(n, listed, "BE-008: " + op + " listed " + listed + " rows after seeding " + n
                    + "; the test doesn't exercise the list");
            return counter.get();
        };
        int one = measure.apply(1);
        int ten = measure.apply(10);
        assertTrue(ten <= one, "BE-008: " + op + " sent " + ten + " statements for 10 rows and " + one
                + " for 1: the count grows with the rows (N+1). Load related rows in one query (IN (:ids)) or a join.");
        assertTrue(one <= budget, "BE-008: " + op + " sent " + one + " statements, over its budget of " + budget);
    }

    /** Fails if repeating {@code op} with the same idempotency key does anything twice. */
    public static void assertIdempotent(String op, Function<String, String> create, ToIntFunction<String> stored) {
        String first = create.apply("key-1");
        String again = create.apply("key-1");
        assertEquals(first, again, "BE-009: repeating " + op
                + " with the same idempotency key created a second result (" + first + ", then " + again + ")");
        assertEquals(1, stored.applyAsInt("key-1"), "BE-009: " + op + " stored more or less than one row for one key");
        assertNotEquals(first, create.apply("key-2"), "BE-009: " + op
                + " returned the same result for a different key; the test doesn't exercise the write");
    }

    /** What an endpoint test sends back to {@link #assertIdempotentEndpoint}. */
    public record Response(int status, String id) {}

    /** Makes one createOrder request as caller (X-User-Id): a null key leaves Idempotency-Key out. */
    @FunctionalInterface
    public interface Send {
        Response send(String caller, String key, int variant);
    }

    /** One of two different createOrder request bodies. */
    public static String body(int variant) {
        return "{\"customerId\": " + (variant + 1) + "}";
    }

    /**
     * Fails unless the write endpoint requires Idempotency-Key and passes it through (BE-010),
     * refuses a reused key with another body with 422 (BE-012), and survives concurrent retries
     * (BE-011).
     */
    public static void assertIdempotentEndpoint(String op, Send send, ToIntFunction<String> stored) {
        Response missing = send.send(ALICE, null, 0);
        assertTrue(missing.status() >= 400 && missing.status() <= 499,
                "BE-010: " + op + " without an Idempotency-Key header returned " + missing.status() + ", want 4xx");
        Response first = send.send(ALICE, "http-key-1", 0);
        Response again = send.send(ALICE, "http-key-1", 0);
        assertTrue(first.status() < 300 && again.status() < 300,
                "BE-010: " + op + " returned " + first.status() + " then " + again.status() + ", want 2xx");
        assertEquals(first.id(), again.id(), "BE-010: repeating " + op
                + " with the same Idempotency-Key header created a second result (" + first.id() + ", then "
                + again.id() + "); is the header passed to the repository?");
        assertEquals(1, stored.applyAsInt("http-key-1"),
                "BE-010: " + op + " stored more or less than one row for the Idempotency-Key header's value");
        assertNotEquals(first.id(), send.send(ALICE, "http-key-2", 0).id(), "BE-010: " + op
                + " returned the same result for a different Idempotency-Key; the test doesn't exercise the write");
        assertBodyMismatch(op, send, stored, first.id());
        assertCallerScope(op, send, first.id());
        assertConcurrentRetries(op, send, stored);
    }

    /** A reused key with a different body is a client bug, not a retry (BE-012). */
    private static void assertBodyMismatch(String op, Send send, ToIntFunction<String> stored, String firstId) {
        Response mismatch = send.send(ALICE, "http-key-1", 1);
        assertEquals(422, mismatch.status(), "BE-012: " + op
                + " with a reused Idempotency-Key and a different body returned " + mismatch.status()
                + ", want 422; store a fingerprint of the request with the key and compare it");
        int n = stored.applyAsInt("http-key-1");
        assertEquals(1, n, "BE-012: " + op + " with a reused key and a different body left " + n + " rows for the key, want 1");
        Response again = send.send(ALICE, "http-key-1", 0);
        assertEquals(firstId, again.id(), "BE-012: after a mismatched body, " + op
                + " with the original body returned " + again.id() + ", want " + firstId);
    }

    public static final String ALICE = "alice";
    public static final String BOB = "bob";

    /**
     * Bob reuses Alice's key with another body (BE-013): he must get his own new order, not hers and
     * not a 422 that reveals her key exists.
     */
    private static void assertCallerScope(String op, Send send, String alicesId) {
        Response bob = send.send(BOB, "http-key-1", 1);
        assertTrue(bob.status() < 300, "BE-013: " + op + " as another caller with an Idempotency-Key Alice used returned "
                + bob.status() + ", want 2xx; scope keys to the caller");
        assertNotEquals(alicesId, bob.id(), "BE-013: " + op
                + " as another caller with Alice's Idempotency-Key returned Alice's result " + bob.id()
                + "; scope keys to the caller");
        Response again = send.send(BOB, "http-key-1", 1);
        assertEquals(bob.id(), again.id(), "BE-013: repeating " + op + " as Bob created a second result ("
                + bob.id() + ", then " + again.id() + ")");
    }

    /** What {@link #assertKeyExpiry} needs from a stack. */
    public interface Expiry {
        String create(String key);

        void age(String key, java.time.Duration by);

        void expire(java.time.Duration ttl);

        int stored(String key);
    }

    /**
     * The cleanup job releases exactly the expired keys (BE-014): several keys past the TTL (more
     * than one batch) are released and usable again; a key just inside the TTL survives and keeps
     * returning its result.
     */
    public static void assertKeyExpiry(String op, java.time.Duration ttl, Expiry e) {
        java.util.Map<String, String> old = new java.util.LinkedHashMap<>();
        for (String k : List.of("expiry-old-1", "expiry-old-2", "expiry-old-3")) {
            old.put(k, e.create(k));
            e.age(k, ttl.plusHours(1));
        }
        String fresh = e.create("expiry-fresh");
        e.age("expiry-fresh", ttl.minusHours(1));
        e.expire(ttl);
        assertEquals(1, e.stored("expiry-fresh"), "BE-014: cleanup released " + op
                + "'s key \"expiry-fresh\", which is still inside its TTL of " + ttl + ": a retry would now write twice");
        old.forEach((k, id) -> {
            int n = e.stored(k);
            assertEquals(0, n, "BE-014: after cleanup, " + n + " rows still hold " + op + "'s expired key \"" + k
                    + "\"; the job must release keys older than " + ttl);
            assertNotEquals(id, e.create(k), "BE-014: after cleanup, " + op + " with expired key \"" + k
                    + "\" returned the old result " + id);
        });
        assertEquals(fresh, e.create("expiry-fresh"), "BE-014: after cleanup, " + op + " with a live key returned a new result");
    }

    public static final int CONCURRENT_RETRIES = 10;

    /**
     * Sends one request CONCURRENT_RETRIES times at once, as a client that retries on timeout would
     * (BE-011): all must succeed with one result and one row stored.
     */
    private static void assertConcurrentRetries(String op, Send send, ToIntFunction<String> stored) {
        String key = "http-key-concurrent";
        java.util.concurrent.CountDownLatch start = new java.util.concurrent.CountDownLatch(1);
        List<Response> results;
        try (var pool = java.util.concurrent.Executors.newFixedThreadPool(CONCURRENT_RETRIES)) {
            List<java.util.concurrent.Future<Response>> futures = new java.util.ArrayList<>();
            for (int i = 0; i < CONCURRENT_RETRIES; i++) {
                futures.add(pool.submit(() -> {
                    start.await();
                    return send.send(ALICE, key, 0);
                }));
            }
            start.countDown();
            results = new java.util.ArrayList<>();
            for (var f : futures) {
                results.add(f.get());
            }
        } catch (InterruptedException | java.util.concurrent.ExecutionException e) {
            throw new IllegalStateException("concurrent requests failed", e);
        }
        List<Integer> failed = results.stream().map(Response::status).filter(s -> s >= 300).toList();
        assertTrue(failed.isEmpty(), "BE-011: " + CONCURRENT_RETRIES + " concurrent " + op
                + " requests with one Idempotency-Key: " + failed.size() + " failed (status " + failed
                + "). A retry racing the first request must get its result, not an error: use INSERT ... ON CONFLICT, not check-then-insert.");
        long distinct = results.stream().map(Response::id).distinct().count();
        assertEquals(1, distinct, "BE-011: " + CONCURRENT_RETRIES + " concurrent " + op
                + " requests with one Idempotency-Key returned " + distinct + " different results");
        int n = stored.applyAsInt(key);
        assertEquals(1, n, "BE-011: " + CONCURRENT_RETRIES + " concurrent " + op
                + " requests with one Idempotency-Key stored " + n + " rows, want 1");
    }

    /** Sends POST {@code path} with a JSON body through MockMvc and reads the {@code id} field. */
    public static Response post(org.springframework.test.web.servlet.MockMvc mvc, String path, String caller, String key, int variant) {
        try {
            var request = org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post(path)
                    .contentType("application/json")
                    .content(body(variant));
            request.header("X-User-Id", caller);
            if (key != null) {
                request.header("Idempotency-Key", key);
            }
            var result = mvc.perform(request).andReturn().getResponse();
            var m = java.util.regex.Pattern.compile("\"id\":(\\d+)").matcher(result.getContentAsString());
            return new Response(result.getStatus(), m.find() ? m.group(1) : "none");
        } catch (Exception e) {
            // An unhandled exception reaches the client as a 500.
            return new Response(500, "error");
        }
    }

    /**
     * A scheduled job takes its advisory lock (BE-015): while another session holds it, a run skips
     * and changes nothing; with it free, the run works; and afterwards no session holds it. Checked
     * through pg_locks, not a try-lock: advisory locks are re-entrant per session, so a try from a
     * pool can land on the session that leaked the lock and succeed.
     */
    public static void assertSingleFlight(String job, DataSource dataSource, long lockId, Runnable seed,
            java.util.function.IntSupplier pending, java.util.function.BooleanSupplier run) {
        seed.run();
        try (java.sql.Connection other = dataSource.getConnection()) {
            JdbcClient held = JdbcClient.create(new org.springframework.jdbc.datasource.SingleConnectionDataSource(other, true));
            assertTrue(held.sql("SELECT pg_try_advisory_lock(:id)").param("id", lockId).query(Boolean.class).single(),
                    "BE-015: lock " + lockId + " was already held before " + job + " ran");
            assertTrue(!run.getAsBoolean(), "BE-015: " + job + " ran while another instance held its advisory lock "
                    + lockId + "; take pg_try_advisory_lock first and skip when it's taken");
            int n = pending.getAsInt();
            assertEquals(1, n, "BE-015: " + job + " changed data while another instance held its lock (" + n + " rows left of 1)");
            held.sql("SELECT pg_advisory_unlock(:id)").param("id", lockId).query(Boolean.class).single();
        } catch (java.sql.SQLException e) {
            throw new IllegalStateException("connection failed", e);
        }
        assertTrue(run.getAsBoolean(), "BE-015: " + job + " skipped with its lock free");
        int left = pending.getAsInt();
        assertEquals(0, left, "BE-015: " + job + " ran but left " + left + " rows of 1 unprocessed");
        int holders = JdbcClient.create(dataSource)
                .sql("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND granted"
                        + " AND ((classid::bigint << 32) | objid::bigint) = :id")
                .param("id", lockId)
                .query(Integer.class)
                .single();
        assertEquals(0, holders, "BE-015: " + job + " finished but its advisory lock " + lockId + " is still held by "
                + holders + " session(s): every later run would skip. Unlock on the same connection, even on error");
    }

    /**
     * One list response, as {@link #assertPageBounds} sees it: the rows' keys (an id or a code) and
     * the cursor, as text, so integer and string cursors page the same way.
     */
    public record PageResponse(int status, List<String> ids, String nextAfter) {}

    /** Sends GET path?query through MockMvc as caller and reads the order ids and nextAfter. */
    public static PageResponse getPage(org.springframework.test.web.servlet.MockMvc mvc, String path, String caller, String query) {
        return getPageAs(mvc, path, query, "id", Map.of("X-User-Id", caller));
    }

    /** Sends GET path?query through MockMvc with headers and reads each item's key and nextAfter. */
    public static PageResponse getPageAs(org.springframework.test.web.servlet.MockMvc mvc, String path, String query, String key,
            Map<String, String> headers) {
        try {
            var req = org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get(path + "?" + query);
            headers.forEach(req::header);
            var result = mvc.perform(req).andReturn().getResponse();
            String json = result.getContentAsString();
            List<String> keys = new java.util.ArrayList<>();
            if (result.getStatus() == 200) {
                var m = java.util.regex.Pattern.compile("\"" + key + "\":(?:\"([^\"]*)\"|(\\d+))").matcher(json);
                while (m.find()) {
                    keys.add(matchedValue(m));
                }
            }
            var n = java.util.regex.Pattern.compile("\"nextAfter\":(?:\"([^\"]*)\"|(\\d+))").matcher(json);
            String next = n.find() ? matchedValue(n) : null;
            return new PageResponse(result.getStatus(), keys, next);
        } catch (Exception e) {
            return new PageResponse(500, List.of(), null);
        }
    }

    /** A JSON value the pattern matched: group 1 for a string, group 2 for a number. */
    private static String matchedValue(java.util.regex.Matcher m) {
        return m.group(1) != null ? m.group(1) : m.group(2);
    }

    /** The region seedRegions puts the others under. */
    public static final String SEED_ROOT = "pg";

    /** Replaces the regions tree with n regions a region admin covering SEED_ROOT sees: SEED_ROOT and n-1 children. */
    public static void seedRegions(JdbcClient jdbc, int n) {
        jdbc.sql("TRUNCATE payments, order_items, orders, regions").update();
        jdbc.sql("INSERT INTO regions (code, parent) VALUES (:r, NULL)").param("r", SEED_ROOT).update();
        jdbc.sql("INSERT INTO regions (code, parent) SELECT :r || '-' || lpad(i::text, 4, '0'), :r FROM generate_series(1, :n - 1) AS i")
                .param("r", SEED_ROOT).param("n", n).update();
    }

    /** The headers of a region admin covering scopes (none = no region header). */
    public static Map<String, String> regionAdmin(List<String> scopes) {
        Map<String, String> h = new java.util.HashMap<>(Map.of("X-User-Id", "rae", "X-User-Roles", "region-admin"));
        if (!scopes.isEmpty()) {
            h.put("X-User-Region", String.join(",", scopes));
        }
        return h;
    }

    /** Adds a new region under parent, as another admin would, and returns its code. */
    public static Function<String, String> createRegionIn(JdbcClient jdbc) {
        var n = new AtomicInteger();
        return parent -> {
            String code = parent + "-rs" + n.incrementAndGet();
            jdbc.sql("INSERT INTO regions (code, parent) VALUES (:c, :p)").param("c", code).param("p", parent).update();
            return code;
        };
    }

    /** Empties the order tables and stores n of Alice's orders without items. */
    public static void seedOrders(JdbcClient jdbc, int n) {
        reset(jdbc);
        jdbc.sql("INSERT INTO orders (status, owner_id) SELECT 'new', 'alice' FROM generate_series(1, :n)").param("n", n).update();
    }

    /**
     * A list endpoint is paged (BE-016). With more rows than the maximum page: no limit returns the
     * default page size; limit=max returns max; limit above max, zero, negative or not a number, and
     * a cursor that can't be one (after=-1), is a 4xx (not silently "everything"); and following nextAfter with limit=max visits every row
     * exactly once and ends.
     */
    public static void assertPageBounds(String op, int maxSize, int defaultSize,
            java.util.function.IntConsumer seed, Function<String, PageResponse> get) {
        int total = maxSize + 50;
        seed.accept(total);
        PageResponse dflt = get.apply("");
        assertTrue(dflt.status() == 200 && dflt.ids().size() == defaultSize, "BE-016: " + op + " without limit returned "
                + dflt.status() + " with " + dflt.ids().size() + " rows, want 200 with the default page of " + defaultSize
                + "; never return the whole table by default");
        PageResponse max = get.apply("limit=" + maxSize);
        assertTrue(max.status() == 200 && max.ids().size() == maxSize, "BE-016: " + op + " with limit=" + maxSize
                + " returned " + max.status() + " with " + max.ids().size() + " rows, want 200 with " + maxSize);
        for (String q : List.of("limit=" + (maxSize + 1), "limit=0", "limit=-1", "limit=abc", "after=-1")) {
            PageResponse r = get.apply(q);
            assertTrue(r.status() >= 400 && r.status() <= 499, "BE-016: " + op + " with " + q + " returned " + r.status()
                    + " with " + r.ids().size() + " rows, want 4xx; reject a page outside 1.." + maxSize);
        }
        java.util.Set<String> seen = new java.util.HashSet<>();
        String query = "limit=" + maxSize;
        for (int i = 0; i < total / maxSize + 2; i++) {
            PageResponse r = get.apply(query);
            assertEquals(200, r.status(), "BE-016: " + op + " with " + query + " returned " + r.status() + " while paging");
            for (String id : r.ids()) {
                assertTrue(seen.add(id), "BE-016: paging " + op + " returned row " + id + " twice; the cursor must move past every row");
            }
            if (r.nextAfter() == null) {
                break;
            }
            query = "limit=" + maxSize + "&after=" + java.net.URLEncoder.encode(r.nextAfter(), java.nio.charset.StandardCharsets.UTF_8);
        }
        assertEquals(total, seen.size(), "BE-016: following nextAfter through " + op + " visited " + seen.size() + " of " + total + " rows");
    }

    /** One route a set of controllers serves. */
    public record Route(String method, String path) {}

    private static final java.util.regex.Pattern PARAM = java.util.regex.Pattern.compile("\\{[^}]+}");

    /** The routes the given controllers declare, from their (merged) @RequestMapping annotations. */
    public static List<Route> routesOf(Class<?>... controllers) {
        List<Route> out = new java.util.ArrayList<>();
        for (Class<?> c : controllers) {
            var base = org.springframework.core.annotation.AnnotatedElementUtils.findMergedAnnotation(
                    c, org.springframework.web.bind.annotation.RequestMapping.class);
            String prefix = base == null || base.path().length == 0 ? "" : base.path()[0];
            for (var m : c.getDeclaredMethods()) {
                var mapping = org.springframework.core.annotation.AnnotatedElementUtils.findMergedAnnotation(
                        m, org.springframework.web.bind.annotation.RequestMapping.class);
                if (mapping == null) {
                    continue;
                }
                String path = prefix + (mapping.path().length == 0 ? "" : mapping.path()[0]);
                for (var verb : mapping.method()) {
                    out.add(new Route(verb.name(), path));
                }
            }
        }
        return out;
    }

    /** What the coverage checks need from one spec operation. */
    private record SpecOp(boolean protectedOp, List<String> roles) {}

    /** "METHOD /path" (params as {}) → whether the operation needs a caller, and its x-roles. */
    // STY-004: SnakeYAML returns untyped maps; the shape is fixed by the OpenAPI format.
    @SuppressWarnings("unchecked")

    private static Map<String, SpecOp> specOperations(String specFile) {
        Map<String, Object> doc;
        try (var in = java.nio.file.Files.newInputStream(java.nio.file.Path.of(specFile))) {
            doc = new org.yaml.snakeyaml.Yaml().load(in);
        } catch (java.io.IOException e) {
            throw new IllegalStateException("read " + specFile, e);
        }
        Object global = doc.get("security");
        Map<String, SpecOp> ops = new java.util.HashMap<>();
        ((Map<String, Map<String, Map<String, Object>>>) doc.get("paths")).forEach((p, methods) -> methods.forEach((m, op) -> {
            Object security = op.containsKey("security") ? op.get("security") : global;
            Object roles = op.getOrDefault("x-roles", List.of());
            ops.put(m.toUpperCase(java.util.Locale.ROOT) + " " + PARAM.matcher(p).replaceAll("{}"),
                    new SpecOp(security instanceof List<?> l && !l.isEmpty(),
                            ((List<?>) roles).stream().map(String::valueOf).toList()));
        }));
        return ops;
    }

    /**
     * The app serves only what the spec lists, and guards it (BE-017): every served route is an
     * operation in specFile, every operation is served, and every operation that needs a caller
     * answers an anonymous request with 401.
     */
    public static void assertRouteCoverage(String specFile, List<Route> routes, java.util.function.ToIntBiFunction<String, String> anonymous) {
        Map<String, SpecOp> ops = specOperations(specFile);
        java.util.Set<String> served = new java.util.HashSet<>();
        List<String> problems = new java.util.ArrayList<>();
        for (Route r : routes) {
            String key = r.method() + " " + PARAM.matcher(r.path()).replaceAll("{}");
            served.add(key);
            if (!ops.containsKey(key)) {
                problems.add(key + " is served but is not in " + specFile + ": document it, with its security, or remove it");
            }
            if (!ops.containsKey(key) || ops.get(key).protectedOp()) {
                int status = anonymous.applyAsInt(r.method(), PARAM.matcher(r.path()).replaceAll("1"));
                if (status != 401) {
                    problems.add(r.method() + " " + r.path() + " answered an anonymous request with " + status + ", want 401");
                }
            }
        }
        ops.keySet().stream().filter(k -> !served.contains(k))
                .forEach(k -> problems.add(k + " is in " + specFile + " but the app doesn't serve it"));
        assertTrue(problems.isEmpty(), "BE-017: " + String.join("; ", problems));
    }

    /** Whether a response to {@code caller} about {@code id} contained that resource. */
    public record Probe(int status, boolean sees) {}

    /**
     * An operation never shows one caller another's data (BE-018). Alice creates a resource and must
     * see it; Bob must not, and his answer for her id must equal his answer for an id that doesn't
     * exist, so he can't learn that it does.
     */
    public static void assertOwnerScoped(String op, Function<String, String> create, java.util.function.BiFunction<String, String, Probe> probe) {
        String id = create.apply(ALICE);
        Probe own = probe.apply(ALICE, id);
        assertTrue(own.status() < 300 && own.sees(), "BE-018: " + op + " as the owner returned " + own.status()
                + " without her resource " + id + "; the test doesn't exercise the operation");
        Probe bob = probe.apply(BOB, id);
        assertTrue(!bob.sees(), "BE-018: " + op + " as another caller returned the owner's resource " + id + "; filter by the caller");
        Probe missing = probe.apply(BOB, "999999999");
        assertEquals(missing.status(), bob.status(), "BE-018: " + op + " as another caller answered " + bob.status()
                + " for the owner's id but " + missing.status() + " for a missing one: the difference tells him the id exists;"
                + " answer both the same (404)");
    }

    /** Sends GET path as caller through MockMvc and returns the status and body. */
    public static Probe getAs(org.springframework.test.web.servlet.MockMvc mvc, String path, String caller, String id) {
        try {
            var res = mvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get(path).header("X-User-Id", caller))
                    .andReturn().getResponse();
            return new Probe(res.getStatus(), res.getStatus() == 200 && res.getContentAsString().matches("(?s).*\"id\":" + id + "\\b.*"));
        } catch (Exception e) {
            return new Probe(500, false);
        }
    }

    /** Sends an anonymous request through MockMvc and returns the status. */
    public static int anonymous(org.springframework.test.web.servlet.MockMvc mvc, String method, String path) {
        try {
            return mvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.request(
                            org.springframework.http.HttpMethod.valueOf(method), path))
                    .andReturn().getResponse().getStatus();
        } catch (Exception e) {
            return 500;
        }
    }

    /** Sends method path as a signed-in caller holding roles; returns the status. */
    @FunctionalInterface
    public interface AuthedSend {
        int send(String method, String path, List<String> roles);
    }

    /**
     * Every route enforces exactly the roles the spec lists in x-roles (BE-019). For each protected
     * operation: a caller with no roles gets 403 when x-roles is non-empty, and doesn't when it is
     * empty; a caller holding the roles gets neither 401 nor 403.
     */
    public static void assertRoleCoverage(String specFile, List<Route> routes, AuthedSend authed) {
        Map<String, SpecOp> ops = specOperations(specFile);
        List<String> problems = new java.util.ArrayList<>();
        for (Route r : routes) {
            SpecOp op = ops.get(r.method() + " " + PARAM.matcher(r.path()).replaceAll("{}"));
            if (op == null || !op.protectedOp()) {
                continue;
            }
            String path = PARAM.matcher(r.path()).replaceAll("1");
            int without = authed.send(r.method(), path, List.of());
            if (!op.roles().isEmpty() && without != 403) {
                problems.add(r.method() + " " + r.path() + " requires " + op.roles() + " but a caller without them got " + without + ", want 403");
            }
            if (op.roles().isEmpty() && without == 403) {
                problems.add(r.method() + " " + r.path() + " refused a caller with 403 though its x-roles is empty");
            }
            int with = authed.send(r.method(), path, op.roles());
            if (with == 401 || with == 403) {
                problems.add(r.method() + " " + r.path() + " refused a caller holding " + op.roles() + " with " + with);
            }
        }
        assertTrue(problems.isEmpty(), "BE-019: " + String.join("; ", problems));
    }

    /** Sends method path through MockMvc as caller "carol" holding roles; returns the status. */
    public static int authedAs(org.springframework.test.web.servlet.MockMvc mvc, String method, String path, List<String> roles) {
        try {
            return mvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.request(
                                    org.springframework.http.HttpMethod.valueOf(method), path)
                            .header("X-User-Id", "carol")
                            .header("X-User-Roles", String.join(",", roles)))
                    .andReturn().getResponse().getStatus();
        } catch (Exception e) {
            return 500;
        }
    }

    /**
     * An operation shows only rows whose scope attribute lies in the caller's scope (BE-020): one of
     * the caller's values, or below one of them in the hierarchy (eu → eu-west, eu-central; us →
     * us-east). A row in eu-west is visible to callers scoped to eu-west, eu (its parent) and [us,
     * eu-west] (any of several); it stays hidden from eu-central, us, an unknown region and a caller
     * with no scope, and a row in eu stays hidden from eu-west (scope reaches down, never up). Hidden
     * answers equal the answer for a row that doesn't exist.
     */
    public static void assertRowScoped(String op, Function<String, String> create,
            java.util.function.BiFunction<List<String>, String, Probe> probe) {
        String row = create.apply("eu-west");
        record Seen(List<String> scopes, String why) {}
        for (Seen c : List.of(
                new Seen(List.of("eu-west"), "the row's own region"),
                new Seen(List.of("eu"), "the parent region: a scope includes its sub-regions"),
                new Seen(List.of("us", "eu-west"), "several regions: check every one, not just the first"))) {
            Probe r = probe.apply(c.scopes(), row);
            assertTrue(r.status() < 300 && r.sees(), "BE-020: " + op + " hid row " + row
                    + " (region eu-west) from a caller scoped to " + c.scopes() + " (" + c.why() + "); got " + r.status());
        }
        String parentRow = create.apply("eu");
        record Hidden(List<String> scopes, String id, String why) {}
        for (Hidden c : List.of(
                new Hidden(List.of("eu-central"), row, "a sibling region"),
                new Hidden(List.of("us"), row, "another region"),
                new Hidden(List.of("eu-west-9"), row, "an unknown region"),
                new Hidden(List.of(), row, "no scope at all: a missing claim must mean nothing, not everything"),
                new Hidden(List.of("eu-west"), parentRow, "a sub-region of the row's region: scope reaches down, never up"))) {
            Probe r = probe.apply(c.scopes(), c.id());
            assertTrue(!r.sees(), "BE-020: " + op + " showed row " + c.id() + " to a caller scoped to " + c.scopes() + " (" + c.why() + ")");
            Probe missing = probe.apply(c.scopes(), "999999999");
            assertEquals(missing.status(), r.status(), "BE-020: " + op + " answered a caller scoped to " + c.scopes() + " "
                    + r.status() + " for row " + c.id() + " but " + missing.status() + " for a missing one: the difference reveals the row");
        }
    }

    /** Stores one of Alice's orders and assigns it to region, as fulfilment would. */
    public static Function<String, String> createInRegion(JdbcClient jdbc) {
        AtomicInteger n = new AtomicInteger();
        return region -> String.valueOf(jdbc.sql("INSERT INTO orders (status, owner_id, region, idempotency_key)"
                        + " VALUES ('new', 'alice', :r, :k) RETURNING id")
                .param("r", region)
                .param("k", "region-key-" + n.incrementAndGet())
                .query(Long.class)
                .single());
    }

    /** Asks GET /support/orders/{id} as a support agent covering scopes (none = no header). */
    public static Probe supportProbe(org.springframework.test.web.servlet.MockMvc mvc, List<String> scopes, String id) {
        try {
            var request = org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get("/support/orders/" + id)
                    .header("X-User-Id", "sam")
                    .header("X-User-Roles", "support");
            if (!scopes.isEmpty()) {
                request.header("X-User-Region", String.join(",", scopes));
            }
            var res = mvc.perform(request).andReturn().getResponse();
            return new Probe(res.getStatus(), res.getStatus() == 200 && res.getContentAsString().matches("(?s).*\"id\":" + id + "\\b.*"));
        } catch (Exception e) {
            return new Probe(500, false);
        }
    }

    /** Restores the seed regions tree (migration V9). */
    public static void resetRegions(JdbcClient jdbc) {
        // orders reference regions (orders_region_fkey), so they go too.
        jdbc.sql("TRUNCATE payments, order_items, orders, regions").update();
        jdbc.sql("INSERT INTO regions (code, parent) VALUES ('eu', NULL), ('us', NULL)").update();
        jdbc.sql("INSERT INTO regions (code, parent) VALUES ('eu-west', 'eu'), ('eu-central', 'eu'), ('us-east', 'us')")
                .update();
    }

    /**
     * What the region contracts need: send(method, code, parent or null, scopes) as a region admin →
     * status; parent(code) from the database (null if missing); exists(code); addOrder(region).
     */
    public interface RegionApi {
        int send(String method, String code, String parent, List<String> scopes);

        String parent(String code);

        boolean exists(String code);

        void addOrder(String region);
    }

    /** Drives /admin/regions through mvc as a region admin, reading the tree with jdbc. */
    public static RegionApi regionApi(org.springframework.test.web.servlet.MockMvc mvc, JdbcClient jdbc) {
        return new RegionApi() {
            @Override
            public int send(String method, String code, String parent, List<String> scopes) {
                try {
                    var req = org.springframework.test.web.servlet.request.MockMvcRequestBuilders.request(
                                    org.springframework.http.HttpMethod.valueOf(method), "/admin/regions/" + code)
                            .header("X-User-Id", "rae")
                            .header("X-User-Roles", "region-admin")
                            .contentType("application/json");
                    if (!scopes.isEmpty()) {
                        req.header("X-User-Region", String.join(",", scopes));
                    }
                    if (parent != null) {
                        req.content("{\"parent\": \"" + parent + "\"}");
                    }
                    return mvc.perform(req).andReturn().getResponse().getStatus();
                } catch (Exception e) {
                    return 500;
                }
            }

            @Override
            public String parent(String code) {
                return jdbc.sql("SELECT parent FROM regions WHERE code = :c").param("c", code).query(String.class)
                        .optional().orElse(null);
            }

            @Override
            public boolean exists(String code) {
                return jdbc.sql("SELECT count(*) FROM regions WHERE code = :c").param("c", code).query(Integer.class).single() > 0;
            }

            @Override
            public void addOrder(String region) {
                jdbc.sql("INSERT INTO orders (status, owner_id, region) VALUES ('new', 'alice', :r)").param("r", region).update();
            }
        };
    }

    /**
     * Writes keep the tree a tree (BE-021), as an admin covering eu: moving a region under its own
     * child or itself is 409; deleting a region with sub-regions or orders is 409; refused writes
     * change nothing.
     */
    public static void assertTreeIntegrity(String putOp, String deleteOp, RegionApi api) {
        List<String> eu = List.of("eu");
        int setup = api.send("PUT", "eu-west-a", "eu-west", eu);
        assertEquals(201, setup, "BE-021: " + putOp + " of eu-west-a under eu-west returned " + setup + ", want 201; can't set up the tree");
        for (String[] c : new String[][] {{"eu-west", "eu-west-a", "eu", "under its own child"}, {"eu-west-a", "eu-west-a", "eu-west", "under itself"}}) {
            int s = api.send("PUT", c[0], c[1], eu);
            assertEquals(409, s, "BE-021: " + putOp + " moving " + c[0] + " " + c[3] + " returned " + s + ", want 409: a region can't be its own ancestor");
            assertEquals(c[2], api.parent(c[0]), "BE-021: the refused " + putOp + " moved " + c[0] + " anyway");
        }
        int d1 = api.send("DELETE", "eu-west", null, eu);
        assertEquals(409, d1, "BE-021: " + deleteOp + " of eu-west, which has a sub-region, returned " + d1 + ", want 409");
        api.addOrder("eu-west-a");
        int d2 = api.send("DELETE", "eu-west-a", null, eu);
        assertEquals(409, d2, "BE-021: " + deleteOp + " of eu-west-a, which has an order, returned " + d2 + ", want 409");
        for (String code : List.of("eu-west", "eu-west-a")) {
            assertTrue(api.exists(code), "BE-021: the refused " + deleteOp + " deleted " + code + " anyway");
        }
    }

    /** One refused write of {@link #assertScopedWrites}: wantParent null = must not exist. */
    private record ScopedCase(String method, String code, String parent, List<String> scopes, String wantParent, String why) {}

    /**
     * A region admin writes only strictly below the regions they cover (BE-022), as an admin
     * covering eu-west: writes outside the subtree, to the covered region itself, or by a caller
     * covering nothing are 404 (like a missing region) and change nothing.
     */
    public static void assertScopedWrites(String putOp, String deleteOp, RegionApi api) {
        List<String> west = List.of("eu-west");
        int ok = api.send("PUT", "eu-west-b", "eu-west", west);
        assertTrue(ok < 300, "BE-022: " + putOp + " of eu-west-b under eu-west by its admin returned " + ok + "; the test doesn't exercise the write");
        for (ScopedCase c : List.of(
                new ScopedCase("PUT", "eu-central-b", "eu-central", west, null, "creating under a sibling region"),
                new ScopedCase("PUT", "eu-x", "eu", west, null, "creating under the covered region's parent"),
                new ScopedCase("PUT", "eu-west", "eu-central", west, "eu", "moving the covered region itself"),
                new ScopedCase("PUT", "eu-west-b", "eu-central", west, "eu-west", "moving a region out of the subtree"),
                new ScopedCase("DELETE", "eu-west", null, west, "eu", "deleting the covered region itself"),
                new ScopedCase("DELETE", "us-east", null, west, "us", "deleting another subtree's region"),
                new ScopedCase("PUT", "eu-west-c", "eu-west", List.of(), null, "a caller covering no region"))) {
            int s = api.send(c.method(), c.code(), c.parent(), c.scopes());
            assertEquals(404, s, "BE-022: " + c.method() + " " + c.code() + " by a caller covering " + c.scopes() + " (" + c.why() + ") returned " + s + ", want 404");
            assertEquals(c.wantParent() != null, api.exists(c.code()), "BE-022: the refused " + c.method() + " " + c.code() + " (" + c.why() + ") changed whether it exists");
            if (c.wantParent() != null) {
                assertEquals(c.wantParent(), api.parent(c.code()), "BE-022: the refused " + c.method() + " " + c.code() + " (" + c.why() + ") moved it");
            }
        }
    }

    /**
     * A PUT and a DELETE can be repeated (BE-023): the same PUT twice gives one region with the same
     * parent (201, then 200); a repeated DELETE is 404.
     */
    public static void assertNaturallyIdempotent(String putOp, String deleteOp, RegionApi api) {
        List<String> eu = List.of("eu");
        int first = api.send("PUT", "eu-west-n", "eu-west", eu);
        int again = api.send("PUT", "eu-west-n", "eu-west", eu);
        assertEquals(List.of(201, 200), List.of(first, again), "BE-023: repeating " + putOp + " returned " + first + " then " + again + ", want 201 then 200");
        assertEquals("eu-west", api.parent("eu-west-n"), "BE-023: after repeating " + putOp + ", eu-west-n has the wrong parent");
        int d1 = api.send("DELETE", "eu-west-n", null, eu);
        int d2 = api.send("DELETE", "eu-west-n", null, eu);
        assertEquals(List.of(204, 404), List.of(d1, d2), "BE-023: repeating " + deleteOp + " returned " + d1 + " then " + d2 + ", want 204 then 404");
        assertTrue(!api.exists("eu-west-n"), "BE-023: eu-west-n still exists after " + deleteOp);
    }

    /** Whether walking up from code ends at a top-level region; a cycle never does. */
    private static boolean reachesRoot(RegionApi api, String code) {
        String at = code;
        for (int i = 0; i < 10; i++) {
            if (!api.exists(at)) {
                return false;
            }
            String parent = api.parent(at);
            if (parent == null) {
                return true;
            }
            at = parent;
        }
        return false;
    }

    /** Runs both requests at the same moment and returns their statuses. */
    private static List<Integer> race(java.util.function.IntSupplier first, java.util.function.IntSupplier second) {
        var start = new java.util.concurrent.CountDownLatch(1);
        try (var pool = java.util.concurrent.Executors.newFixedThreadPool(2)) {
            var f1 = pool.submit(() -> {
                start.await();
                return first.getAsInt();
            });
            var f2 = pool.submit(() -> {
                start.await();
                return second.getAsInt();
            });
            start.countDown();
            return List.of(f1.get(), f2.get());
        } catch (InterruptedException | java.util.concurrent.ExecutionException e) {
            throw new IllegalStateException("race failed", e);
        }
    }

    /**
     * Racing writes can't break the tree (BE-024), as an admin covering eu, over a few rounds: two
     * regions moved under each other at the same moment (at most one succeeds, no cycle remains),
     * and a region deleted while a child is created under it (no orphan, no 5xx: the losing request
     * gets 404 or 409).
     */
    public static void assertConcurrentTreeWrites(String putOp, String deleteOp, RegionApi api) {
        List<String> eu = List.of("eu");
        for (int i = 0; i < 3; i++) {
            String a = "eu-west-r" + i + "a";
            String b = "eu-west-r" + i + "b";
            api.send("PUT", a, "eu-west", eu);
            api.send("PUT", b, "eu-west", eu);
            List<Integer> moves = race(() -> api.send("PUT", a, b, eu), () -> api.send("PUT", b, a, eu));
            assertTrue(!(moves.get(0) < 300 && moves.get(1) < 300), "BE-024: racing " + putOp + " of " + a + " under " + b
                    + " and " + b + " under " + a + " both succeeded (" + moves + "); check and write inside one tree lock");
            assertTrue(reachesRoot(api, a) && reachesRoot(api, b), "BE-024: racing " + putOp + " left a cycle between " + a + " and " + b);
            String c = "eu-west-r" + i + "c";
            String child = "eu-west-r" + i + "c1";
            api.send("PUT", c, "eu-west", eu);
            List<Integer> both = race(() -> api.send("DELETE", c, null, eu), () -> api.send("PUT", child, c, eu));
            assertTrue(!api.exists(child) || reachesRoot(api, child), "BE-024: racing " + deleteOp + " and " + putOp + " left " + child + " orphaned");
            List<Integer> statuses = new java.util.ArrayList<>(moves);
            statuses.addAll(both);
            assertTrue(statuses.stream().allMatch(st -> st < 500), "BE-024: racing tree writes answered " + statuses
                    + "; a lost race is 404 or 409, never 5xx");
        }
    }

    /** PUT and DELETE /admin/root-regions/{code} as a region-root-admin, returning the status. */
    public interface RootApi {
        int put(String code);

        int delete(String code);
    }

    /** Drives /admin/root-regions through mvc as a region-root-admin. */
    public static RootApi rootApi(org.springframework.test.web.servlet.MockMvc mvc) {
        return new RootApi() {
            @Override
            public int put(String code) {
                return send(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put("/admin/root-regions/" + code));
            }

            @Override
            public int delete(String code) {
                return send(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete("/admin/root-regions/" + code));
            }

            private int send(org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder req) {
                try {
                    return mvc.perform(req.header("X-User-Id", "rory").header("X-User-Roles", "region-root-admin"))
                            .andReturn().getResponse().getStatus();
                } catch (Exception e) {
                    return 500;
                }
            }
        };
    }

    /**
     * Creating and deleting top-level regions keeps the tree valid. A new root is 201, a repeat 200;
     * deleting an empty root is 204, then 404 (BE-023). A code that exists under a parent is 409 on
     * create and stays where it is; deleting a sub-region through the root endpoint is 404 and
     * deletes nothing; deleting a root with sub-regions or orders is 409 (BE-021). An invalid code is
     * 400. Racing a root creation against a region admin creating the same code, two root creations,
     * and a root deletion against a child being created under it, each end with one region, created
     * once, no orphan and no 5xx (BE-024).
     */
    public static void assertRootRegionWrites(String putOp, String deleteOp, RootApi roots, RegionApi api) {
        assertEquals(201, roots.put("apac"), "BE-023: " + putOp + " of a new root apac didn't return 201");
        assertEquals(200, roots.put("apac"), "BE-023: repeating " + putOp + " of apac didn't return 200: a repeat changes nothing");
        assertTrue(api.exists("apac") && api.parent("apac") == null, "BE-023: after " + putOp + " apac is not a top-level region");
        int moved = roots.put("eu-west");
        assertEquals(409, moved, "BE-021: " + putOp + " of eu-west, which exists under eu, returned " + moved
                + ", want 409: create-only, never move a region to the top");
        assertEquals("eu", api.parent("eu-west"), "BE-021: the refused " + putOp + " moved eu-west to parent " + api.parent("eu-west"));
        assertEquals(400, roots.put("Not_A_Code"), putOp + " of an invalid code didn't return 400");
        assertRootDeletes(deleteOp, roots, api);
        for (int i = 0; i < 3; i++) {
            raceRoot(putOp, roots, api, i);
            raceRootDelete(deleteOp, roots, api, i);
        }
    }

    private static void assertRootDeletes(String deleteOp, RootApi roots, RegionApi api) {
        int gone = roots.delete("apac");
        assertEquals(204, gone, "BE-023: " + deleteOp + " of the empty root apac returned " + gone + ", want 204");
        int again = roots.delete("apac");
        assertEquals(404, again, "BE-023: repeating " + deleteOp + " of apac returned " + again + ", want 404");
        roots.put("ap-o");
        api.addOrder("ap-o");
        for (String[] c : new String[][] {{"eu", "it has sub-regions"}, {"ap-o", "it has orders"}}) {
            int st = roots.delete(c[0]);
            assertEquals(409, st, "BE-021: " + deleteOp + " of " + c[0] + " returned " + st + ", want 409: " + c[1]);
            assertTrue(api.exists(c[0]), "BE-021: the refused " + deleteOp + " deleted " + c[0] + " anyway");
        }
        int sub = roots.delete("us-east");
        assertEquals(404, sub, "BE-021: " + deleteOp + " of us-east, a sub-region, returned " + sub
                + ", want 404: the root endpoint deletes only top-level regions");
        assertTrue(api.exists("us-east"), "BE-021: " + deleteOp + " deleted the sub-region us-east");
    }

    private static void raceRoot(String putOp, RootApi roots, RegionApi api, int i) {
        String code = "ap-r" + i;
        String twin = "ap-t" + i;
        List<Integer> mixed = race(() -> roots.put(code), () -> api.send("PUT", code, "eu", List.of("eu")));
        List<Integer> twins = race(() -> roots.put(twin), () -> roots.put(twin));
        assertEquals(1, java.util.Collections.frequency(mixed, 201), "BE-024: racing " + putOp + " and putRegion of " + code
                + " created it " + java.util.Collections.frequency(mixed, 201) + " times (" + mixed + "), want once");
        assertEquals(1, java.util.Collections.frequency(twins, 201), "BE-024: racing " + putOp + " of " + twin
                + " against itself created it " + java.util.Collections.frequency(twins, 201) + " times (" + twins + "), want once");
        List<Integer> all = new java.util.ArrayList<>(mixed);
        all.addAll(twins);
        assertTrue(all.stream().allMatch(s -> s < 500), "BE-024: racing " + putOp + " answered " + all
                + "; a lost race is 200, 404 or 409, never 5xx");
    }

    private static void raceRootDelete(String deleteOp, RootApi roots, RegionApi api, int i) {
        String root = "ap-d" + i;
        String child = "ap-d" + i + "-c";
        roots.put(root);
        List<Integer> got = race(() -> roots.delete(root), () -> api.send("PUT", child, root, List.of(root)));
        assertTrue(!api.exists(child) || reachesRoot(api, child), "BE-024: racing " + deleteOp + " of " + root
                + " and creating " + child + " under it left " + child + " orphaned");
        assertTrue(got.stream().allMatch(s -> s < 500), "BE-024: racing " + deleteOp + " answered " + got
                + "; a lost race is 404 or 409, never 5xx");
    }

    /**
     * A hierarchy filter on a row-scoped list narrows the caller's scope and never widens it
     * (BE-020), on the seed tree (eu → eu-west, eu-central; us → us-east). list(scopes, query) sends
     * the request as a caller covering scopes (empty = none). With param=<region> the list holds
     * exactly that region's direct sub-regions the caller may see: no grandchildren, no siblings
     * outside the scope, nothing under a region outside it (answered exactly like a region that
     * doesn't exist), nothing for a caller without scope. An invalid value is a 4xx, and paging
     * through a filtered list visits each row once.
     */
    public static void assertScopedFilter(String op, String param, Function<String, String> create,
            java.util.function.BiFunction<List<String>, String, PageResponse> list) {
        String child = create.apply("eu-west");
        create.apply(child); // a grandchild of eu-west, which the filter must leave out
        Function<String, String> q = v -> param + "=" + v + "&limit=100";
        PageResponse direct = list.apply(List.of("eu"), q.apply("eu-west"));
        assertEquals(List.of(child), direct.ids(), op + " with " + param + "=eu-west returned " + direct.ids()
                + ", want only its direct sub-region [" + child + "]");
        record Case(List<String> scopes, String value, List<String> want, String why) {}
        for (Case c : List.of(
                new Case(List.of("eu-west"), "eu", List.of("eu-west"), "a sibling outside the caller's scope (eu-central) must stay hidden"),
                new Case(List.of("eu-west"), "us", List.of(), "the children of a region outside the scope"),
                new Case(List.of(), "eu", List.of(), "a caller without scope sees nothing, filtered or not"))) {
            PageResponse r = list.apply(c.scopes(), q.apply(c.value()));
            assertTrue(r.status() == 200 && r.ids().equals(c.want()), "BE-020: " + op + " with " + param + "=" + c.value()
                    + " as a caller covering " + c.scopes() + " returned " + r.status() + " " + r.ids() + ", want 200 " + c.want() + ": " + c.why());
        }
        int hidden = list.apply(List.of("eu-west"), q.apply("us")).status();
        int missing = list.apply(List.of("eu-west"), q.apply("zz-none")).status();
        assertEquals(missing, hidden, "BE-020: " + op + " answered " + hidden + " for " + param + "=us (outside the scope) but "
                + missing + " for a region that doesn't exist: the difference reveals it");
        int bad = list.apply(List.of("eu"), param + "=Not_A_Code").status();
        assertTrue(bad >= 400 && bad <= 499, op + " with an invalid " + param + " returned " + bad + ", want 4xx");
        List<String> seen = new java.util.ArrayList<>();
        String query = param + "=eu&limit=1";
        for (int i = 0; i < 5; i++) {
            PageResponse r = list.apply(List.of("eu"), query);
            seen.addAll(r.ids());
            if (r.nextAfter() == null) {
                break;
            }
            query = param + "=eu&limit=1&after=" + r.nextAfter();
        }
        assertEquals(List.of("eu-central", "eu-west"), seen, "BE-016: paging " + op + " with " + param
                + "=eu one row at a time visited " + seen + ", want [eu-central, eu-west]: the cursor must keep the filter");
    }

    /**
     * A depth filter on a row-scoped list counts levels from the caller's covered regions and never
     * widens the scope (BE-020), on the seed tree (eu → eu-west, eu-central; us → us-east) with a
     * child and a grandchild added under eu-west. depth=0 is the covered regions; each step adds one
     * level; a caller covering eu-west never sees its parent or siblings; a region under two covered
     * regions is listed once; a caller without scope sees nothing. A negative, too large or
     * non-integer depth, or depth with parent, is a 4xx; paging keeps the filter. The scope cases
     * come first: the first failed assertion stops the test, and a leak must be reported as BE-020.
     */
    public static void assertDepthFilter(String op, String param, Function<String, String> create,
            java.util.function.BiFunction<List<String>, String, PageResponse> list) {
        String child = create.apply("eu-west");
        String grandchild = create.apply(child);
        List<String> eu = List.of("eu");
        List<String> west = List.of("eu-west");
        record Case(List<String> scopes, int depth, List<String> want, String tag, String why) {}
        for (Case c : List.of(
                new Case(west, 1, List.of("eu-west", child), "BE-020: ", "depth counts down from the covered region; its parent and siblings stay hidden"),
                new Case(west, 10, List.of("eu-west", child, grandchild), "BE-020: ", "however deep, never above or beside the covered region"),
                new Case(List.of("eu", "eu-west"), 1, List.of("eu", "eu-central", "eu-west", child), "BE-020: ", "a region under two covered regions is listed once"),
                new Case(List.of(), 5, List.of(), "BE-020: ", "a caller without scope sees nothing, filtered or not"),
                new Case(eu, 0, List.of("eu"), "", "depth 0 is the covered regions themselves"),
                new Case(eu, 1, List.of("eu", "eu-central", "eu-west"), "", "one level below eu"),
                new Case(eu, 2, List.of("eu", "eu-central", "eu-west", child), "", "two levels below eu"),
                new Case(eu, 3, List.of("eu", "eu-central", "eu-west", child, grandchild), "", "three levels below eu"),
                new Case(List.of("eu-west", "us"), 0, List.of("eu-west", "us"), "", "every covered region is a starting point"))) {
            PageResponse r = list.apply(c.scopes(), param + "=" + c.depth() + "&limit=100");
            assertTrue(r.status() == 200 && r.ids().equals(c.want()), c.tag() + op + " with " + param + "=" + c.depth()
                    + " as a caller covering " + c.scopes() + " returned " + r.status() + " " + r.ids() + ", want 200 " + c.want() + ": " + c.why());
        }
        for (String bad : List.of(param + "=-1", param + "=11", param + "=abc", param + "=1&parent=eu")) {
            int st = list.apply(eu, bad).status();
            assertTrue(st >= 400 && st <= 499, op + " with " + bad + " returned " + st + ", want 4xx");
        }
        List<String> seen = new java.util.ArrayList<>();
        String query = param + "=1&limit=1";
        for (int i = 0; i < 6; i++) {
            PageResponse r = list.apply(eu, query);
            seen.addAll(r.ids());
            if (r.nextAfter() == null) {
                break;
            }
            query = param + "=1&limit=1&after=" + r.nextAfter();
        }
        assertEquals(List.of("eu", "eu-central", "eu-west"), seen, "BE-016: paging " + op + " with " + param
                + "=1 one row at a time visited " + seen + ", want [eu, eu-central, eu-west]: the cursor must keep the filter");
    }

    /**
     * Orders {code, parent} rows the way listRegions' sort does: by code, or by parent then code; a
     * leading "-" reverses the whole order.
     */
    private static List<String> sortedCodes(List<String[]> rows, String sort) {
        java.util.Comparator<String[]> byCode = java.util.Comparator.comparing(r -> r[0]);
        java.util.Comparator<String[]> order = sort.replaceFirst("^-", "").equals("parent")
                ? java.util.Comparator.<String[], String>comparing(r -> r[1]).thenComparing(byCode)
                : byCode;
        if (sort.startsWith("-")) {
            order = order.reversed();
        }
        return rows.stream().sorted(order).map(r -> r[0]).toList();
    }

    /**
     * Every order of a sortable list pages correctly (BE-016), on the seed tree with two children
     * added under eu-west (so the parent order has ties to break), as a caller covering eu and us.
     * Each of code, -code, parent and -parent returns the rows in that order, and following nextAfter
     * two rows at a time visits the same rows in the same order, each once. No sort means code. An
     * unknown sort, a cursor that isn't one, and a cursor from another order are 4xx. Sorting never
     * shows a caller covering eu-west more than its subtree (BE-020), checked first.
     */
    public static void assertSortedPaging(String op, String param, Function<String, String> create,
            java.util.function.BiFunction<List<String>, String, PageResponse> list) {
        String a = create.apply("eu-west");
        String b = create.apply("eu-west");
        List<String[]> rows = List.of(new String[] {"eu", ""}, new String[] {"eu-central", "eu"}, new String[] {"eu-west", "eu"},
                new String[] {"us", ""}, new String[] {"us-east", "us"}, new String[] {a, "eu-west"}, new String[] {b, "eu-west"});
        List<String[]> west = List.of(new String[] {"eu-west", "eu"}, new String[] {a, "eu-west"}, new String[] {b, "eu-west"});
        List<String> scoped = list.apply(List.of("eu-west"), param + "=-parent&limit=100").ids();
        assertEquals(sortedCodes(west, "-parent"), scoped, "BE-020: " + op + " with " + param
                + "=-parent as a caller covering [eu-west] returned " + scoped + ": sorting must not widen the scope");
        List<String> both = List.of("eu", "us");
        for (String sort : List.of("code", "-code", "parent", "-parent")) {
            List<String> want = sortedCodes(rows, sort);
            List<String> full = list.apply(both, param + "=" + sort + "&limit=100").ids();
            assertEquals(want, full, "BE-016: " + op + " with " + param + "=" + sort + " returned " + full + ", want " + want);
            List<String> seen = new java.util.ArrayList<>();
            String query = param + "=" + sort + "&limit=2";
            for (int i = 0; i < 10; i++) {
                PageResponse r = list.apply(both, query);
                seen.addAll(r.ids());
                if (r.nextAfter() == null) {
                    break;
                }
                query = param + "=" + sort + "&limit=2&after=" + r.nextAfter();
            }
            assertEquals(want, seen, "BE-016: paging " + op + " with " + param + "=" + sort + " two rows at a time visited " + seen
                    + ", want " + want + ": the cursor must carry the sort key and compare in the sort's direction");
        }
        List<String> dflt = list.apply(both, "limit=100").ids();
        assertEquals(sortedCodes(rows, "code"), dflt, "BE-016: " + op + " without " + param + " returned " + dflt + ", want code order");
        String first = list.apply(both, param + "=-code&limit=2").nextAfter();
        assertTrue(first != null, "BE-016: " + op + " with " + param + "=-code&limit=2 returned no nextAfter");
        for (String q : List.of(param + "=name", param + "=code&after=not-a-cursor", param + "=code&limit=2&after=" + first)) {
            int st = list.apply(both, q).status();
            assertTrue(st >= 400 && st <= 499, "BE-016: " + op + " with " + q + " returned " + st
                    + ", want 4xx: a cursor works only with the order that issued it");
        }
    }

    /**
     * A keyword search matches literally and stays in scope, on the seed tree with two children added
     * under eu-west, as a caller covering eu and us. First the scope (BE-020): a caller covering
     * eu-west searching "eu" sees only eu-west and its children, and a caller without scope nothing.
     * Then the literal match (BE-025): "_", "%", "e_" and a backslash match no code, because none
     * contains them; a search built with LIKE '%' || q || '%' would treat them as wildcards. Then the
     * plain behaviour: substrings, case ignored, a keyword over 30 characters is a 4xx, and paging
     * keeps the search.
     */
    public static void assertSearchFilter(String op, String param, Function<String, String> create,
            java.util.function.BiFunction<List<String>, String, PageResponse> list) {
        String a = create.apply("eu-west");
        String b = create.apply("eu-west");
        List<String> both = List.of("eu", "us");
        record Case(String tag, List<String> scopes, String keyword, List<String> want, String why) {}
        String literal = "no code contains it; the keyword must match literally, not as a LIKE pattern";
        for (Case c : List.of(
                new Case("BE-020: ", List.of("eu-west"), "eu", List.of("eu-west", a, b), "a search stays inside the caller's subtree"),
                new Case("BE-020: ", List.of(), "eu", List.of(), "a caller without scope finds nothing"),
                new Case("BE-025: ", both, "_", List.of(), literal),
                new Case("BE-025: ", both, "%", List.of(), literal),
                new Case("BE-025: ", both, "e_", List.of(), literal),
                new Case("BE-025: ", both, "\\", List.of(), literal),
                new Case("", both, "west", List.of("eu-west", a, b), "a substring of the code"),
                new Case("", both, "EAST", List.of("us-east"), "case is ignored"),
                new Case("", both, "zzz", List.of(), "nothing matches"))) {
            PageResponse r = list.apply(c.scopes(), param + "=" + java.net.URLEncoder.encode(c.keyword(), java.nio.charset.StandardCharsets.UTF_8) + "&limit=100");
            assertTrue(r.status() == 200 && r.ids().equals(c.want()), c.tag() + op + " with " + param + "=\"" + c.keyword()
                    + "\" as a caller covering " + c.scopes() + " returned " + r.status() + " " + r.ids() + ", want 200 " + c.want() + ": " + c.why());
        }
        int st = list.apply(both, param + "=" + "a".repeat(31)).status();
        assertTrue(st >= 400 && st <= 499, op + " with a 31-character " + param + " returned " + st + ", want 4xx");
        List<String> seen = new java.util.ArrayList<>();
        String query = param + "=eu&limit=2";
        for (int i = 0; i < 10; i++) {
            PageResponse r = list.apply(both, query);
            seen.addAll(r.ids());
            if (r.nextAfter() == null) {
                break;
            }
            query = param + "=eu&limit=2&after=" + r.nextAfter();
        }
        assertEquals(List.of("eu", "eu-central", "eu-west", a, b), seen, "BE-016: paging " + op + " with " + param
                + "=eu two rows at a time visited " + seen + ": the cursor must keep the search");
    }

    /** One response as {@link #assertNaturalKeyDedup} sees it: the status and the resource id ("" when none). */
    public record Sent(int status, String id) {}

    /** Posts a payment for orderId to /payments as the payment processor; variant 1 changes the amount. */
    public static java.util.function.BiFunction<String, Integer, Sent> sendPayment(org.springframework.test.web.servlet.MockMvc mvc, long orderId) {
        return (ref, variant) -> {
            try {
                var res = mvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post("/payments")
                                .header("X-User-Id", "psp")
                                .header("X-User-Roles", "payment-processor")
                                .contentType("application/json")
                                .content("{\"paymentRef\":\"" + ref + "\",\"orderId\":" + orderId + ",\"amount\":" + (100 + variant) + "}"))
                        .andReturn().getResponse();
                var m = java.util.regex.Pattern.compile("\"id\":(\\d+)").matcher(res.getContentAsString());
                return new Sent(res.getStatus(), res.getStatus() < 300 && m.find() ? m.group(1) : "");
            } catch (Exception e) {
                return new Sent(500, "");
            }
        };
    }

    /** Counts the payments with a payment_ref. */
    public static ToIntFunction<String> storedPayments(JdbcClient jdbc) {
        return ref -> jdbc.sql("SELECT count(*) FROM payments WHERE payment_ref = :r").param("r", ref).query(Integer.class).single();
    }

    /**
     * A POST deduplicated on a natural key (x-natural-key) can be repeated safely (BE-023).
     * send(key, variant) posts with that key; variants 0 and 1 differ in a field other than the key.
     * The first request creates (201); the same request again returns the same resource (200),
     * nothing new stored; the key with another body is refused (409 or 422); ten concurrent first
     * requests with a new key create it once, all 2xx with one id; another key is another resource.
     */
    public static void assertNaturalKeyDedup(String op, java.util.function.BiFunction<String, Integer, Sent> send, ToIntFunction<String> stored) {
        Sent first = send.apply("nk-1", 0);
        assertTrue(first.status() == 201 && !first.id().isEmpty(), "BE-023: " + op + " with a new key returned " + first + ", want 201 with an id");
        Sent again = send.apply("nk-1", 0);
        assertTrue(again.status() == 200 && again.id().equals(first.id()), "BE-023: repeating " + op + " returned " + again.status()
                + " with id \"" + again.id() + "\", want 200 with the same id \"" + first.id() + "\": a repeat is the same resource, not an error or a new one");
        int other = send.apply("nk-1", 1).status();
        assertTrue(other == 409 || other == 422, "BE-023: " + op + " with a used key and another body returned " + other + ", want 409 or 422");
        assertEquals(1, stored.applyAsInt("nk-1"), "BE-023: after repeats of " + op + ", the key is stored more than once");
        List<Sent> got = concurrently(10, () -> send.apply("nk-2", 0));
        boolean ok = got.stream().allMatch(r -> (r.status() == 200 || r.status() == 201) && r.id().equals(got.get(0).id()));
        assertTrue(ok, "BE-023: 10 concurrent " + op + " with one key answered " + got + "; want 2xx and one id: a lost race returns the winner's resource");
        long created = got.stream().filter(r -> r.status() == 201).count();
        int count = stored.applyAsInt("nk-2");
        assertTrue(created == 1 && count == 1, "BE-023: 10 concurrent " + op + " with one key created " + created + " and stored " + count + " rows, want 1 and 1");
        assertNotEquals(first.id(), send.apply("nk-3", 0).id(), "BE-023: " + op + " with another key returned the first resource");
    }

    /** Runs n copies of call at the same moment and returns their results. */
    private static <T> List<T> concurrently(int n, java.util.function.Supplier<T> call) {
        var start = new java.util.concurrent.CountDownLatch(1);
        try (var pool = java.util.concurrent.Executors.newFixedThreadPool(n)) {
            List<java.util.concurrent.Future<T>> futures = new java.util.ArrayList<>();
            for (int i = 0; i < n; i++) {
                futures.add(pool.submit(() -> {
                    start.await();
                    return call.get();
                }));
            }
            start.countDown();
            List<T> out = new java.util.ArrayList<>();
            for (var f : futures) {
                out.add(f.get());
            }
            return out;
        } catch (InterruptedException | java.util.concurrent.ExecutionException e) {
            throw new IllegalStateException("concurrent calls failed", e);
        }
    }
}
