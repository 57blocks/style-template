package com.example.order.repository;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.example.web.CallerInterceptor;
import java.io.IOException;
import java.lang.reflect.Proxy;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BiConsumer;
import java.util.function.BiFunction;
import java.util.function.BooleanSupplier;
import java.util.function.Function;
import java.util.function.IntConsumer;
import java.util.function.IntSupplier;
import java.util.function.Supplier;
import java.util.function.ToIntBiFunction;
import java.util.function.ToIntFunction;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.sql.DataSource;
import org.springframework.core.annotation.AnnotatedElementUtils;
import org.springframework.http.HttpMethod;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.assertj.MockMvcTester;
import org.springframework.test.web.servlet.assertj.MvcTestResult;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders;
import org.springframework.web.bind.annotation.RequestMapping;
import org.yaml.snakeyaml.Yaml;

/**
 * The contract test helpers every stack shares the shape of. tooling/scripts/check-api-tests.mjs
 * checks that every operation in contracts/api/openapi.yaml has a test calling the helpers its
 * extensions ask for.
 */
public final class OrderContract {
    private OrderContract() {}

    public static final String ALICE = "alice";
    public static final String BOB = "bob";

    /** The spec every route must be in, relative to stacks/jvm, where Gradle runs the tests. */
    public static final String SPEC_FILE = "../../contracts/api/openapi.yaml";

    /** How many copies of one request the concurrency checks fire at the same moment. */
    public static final int CONCURRENT_RETRIES = 10;

    /** Counts SQL statements prepared on connections from the wrapped data source. */
    public static final class Counted {
        public final JdbcClient jdbc;
        /**
         * The same database, uncounted: for code that must not add to count, such as a repository
         * built on a DataSource or a job pinning its own connection.
         */
        public final DataSource dataSource;

        public final AtomicInteger count = new AtomicInteger();
        /** The data source jdbc uses: every statement on it adds to count. */
        public final DataSource counted;

        Counted(DataSource real) {
            this.dataSource = real;
            DataSource counting = (DataSource) Proxy.newProxyInstance(
                    DataSource.class.getClassLoader(), new Class<?>[] {DataSource.class}, (proxy, method, args) -> {
                        Object result = method.invoke(real, args);
                        return method.getName().equals("getConnection")
                                ? countingConnection((Connection) result)
                                : result;
                    });
            this.counted = counting;
            this.jdbc = JdbcClient.create(counting);
        }

        private Connection countingConnection(Connection real) {
            return (Connection) Proxy.newProxyInstance(
                    Connection.class.getClassLoader(), new Class<?>[] {Connection.class}, (proxy, method, args) -> {
                        if (method.getName().startsWith("prepare")
                                || method.getName().equals("createStatement")) {
                            count.incrementAndGet();
                        }
                        return method.invoke(real, args);
                    });
        }
    }

    public static Counted open() {
        String url = System.getenv("STYLE_TEST_JDBC_URL");
        if (url == null || url.isEmpty()) {
            throw new IllegalStateException("contract tests need STYLE_TEST_JDBC_URL (run `make db-up`)");
        }
        return new Counted(new DriverManagerDataSource(url));
    }

    public static void reset(JdbcClient jdbc) {
        jdbc.sql("TRUNCATE order_items, orders RESTART IDENTITY CASCADE").update();
    }

    /** A response as the helpers read it: the status and the body as text. */
    private record Reply(int status, String body) {}

    /**
     * Sends request through mvc. An exception no handler resolved reaches a real client as a 500,
     * so it is reported as one.
     */
    private static Reply perform(MockMvc mvc, MockHttpServletRequestBuilder request) {
        MvcTestResult result = MockMvcTester.create(mvc).perform(request);
        if (result.getUnresolvedException() != null) {
            return new Reply(500, "");
        }
        MockHttpServletResponse response = result.getResponse();
        return new Reply(response.getStatus(), new String(response.getContentAsByteArray(), StandardCharsets.UTF_8));
    }

    private static final Pattern ID_FIELD = Pattern.compile("\"id\":(\\d+)");

    /** The body's numeric id field, or "" when it has none. */
    private static String idOf(String body) {
        Matcher id = ID_FIELD.matcher(body);
        return id.find() ? id.group(1) : "";
    }

    private static final Pattern STATUS_FIELD = Pattern.compile("\"status\":\"([^\"]*)\"");

    /** The body's string status field, or "" when it has none. */
    private static String statusOf(String body) {
        Matcher status = STATUS_FIELD.matcher(body);
        return status.find() ? status.group(1) : "";
    }

    /**
     * Runs every call at the same moment, each on its own thread, and returns their results in
     * order, as clients retrying or racing each other would.
     */
    private static <T> List<T> concurrently(List<Supplier<T>> calls) {
        var start = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(calls.size())) {
            List<Future<T>> futures = new ArrayList<>();
            for (Supplier<T> call : calls) {
                futures.add(pool.submit(() -> {
                    start.await();
                    return call.get();
                }));
            }
            start.countDown();
            List<T> results = new ArrayList<>();
            for (Future<T> future : futures) {
                results.add(future.get());
            }
            return results;
        } catch (InterruptedException | ExecutionException e) {
            throw new IllegalStateException("concurrent calls failed", e);
        }
    }

    /** Fails if {@code op} sends more statements for 10 rows than for 1 (N+1), or more than budget. */
    public static void assertQueryBudget(
            String op, int budget, AtomicInteger counter, IntConsumer seed, IntSupplier list) {
        Function<Integer, Integer> measure = rows -> {
            seed.accept(rows);
            counter.set(0);
            int listed = list.getAsInt();
            assertEquals(
                    rows,
                    listed,
                    "BE-008: " + op + " listed " + listed + " rows after seeding " + rows
                            + "; the test doesn't exercise the list");
            return counter.get();
        };
        int one = measure.apply(1);
        int ten = measure.apply(10);
        assertTrue(
                ten <= one,
                "BE-008: " + op + " sent " + ten + " statements for 10 rows and " + one
                        + " for 1: the count grows with the rows (N+1). Load related rows in one query (IN (:ids)) or a join.");
        assertTrue(one <= budget, "BE-008: " + op + " sent " + one + " statements, over its budget of " + budget);
    }

    /** Fails if repeating {@code op} with the same idempotency key does anything twice. */
    public static void assertIdempotent(String op, Function<String, String> create, ToIntFunction<String> stored) {
        String first = create.apply("key-1");
        String again = create.apply("key-1");
        assertEquals(
                first,
                again,
                "BE-009: repeating " + op + " with the same idempotency key created a second result (" + first
                        + ", then " + again + ")");
        assertEquals(1, stored.applyAsInt("key-1"), "BE-009: " + op + " stored more or less than one row for one key");
        assertNotEquals(
                first,
                create.apply("key-2"),
                "BE-009: " + op + " returned the same result for a different key; the test doesn't exercise the write");
    }

    /**
     * What a write endpoint answered: the HTTP status, the created resource's id and the order's
     * status field ("" when the body has none).
     */
    public record Response(int status, String id, String orderStatus) {}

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
     * Fails unless the write endpoint requires Idempotency-Key and passes it through, refuses a
     * reused key with another body with 422, scopes keys to the caller, and survives concurrent
     * retries.
     */
    public static void assertIdempotentEndpoint(String op, Send send, ToIntFunction<String> stored) {
        Response missing = send.send(ALICE, null, 0);
        assertTrue(
                missing.status() >= 400 && missing.status() <= 499,
                "BE-010: " + op + " without an Idempotency-Key header returned " + missing.status() + ", want 4xx");
        Response first = send.send(ALICE, "http-key-1", 0);
        Response again = send.send(ALICE, "http-key-1", 0);
        assertTrue(
                first.status() < 300 && again.status() < 300,
                "BE-010: " + op + " returned " + first.status() + " then " + again.status() + ", want 2xx");
        assertEquals(
                first.id(),
                again.id(),
                "BE-010: repeating " + op + " with the same Idempotency-Key header created a second result ("
                        + first.id() + ", then " + again.id() + "); is the header passed to the repository?");
        assertEquals(
                1,
                stored.applyAsInt("http-key-1"),
                "BE-010: " + op + " stored more or less than one row for the Idempotency-Key header's value");
        assertNotEquals(
                first.id(),
                send.send(ALICE, "http-key-2", 0).id(),
                "BE-010: " + op
                        + " returned the same result for a different Idempotency-Key; the test doesn't exercise the write");
        assertBodyMismatch(op, send, stored, first.id());
        assertCallerScope(op, send, first.id());
        assertConcurrentRetries(op, send, stored);
    }

    /**
     * A retried write answers with the order as it is stored now: after the first request,
     * setStatus changes the stored order's status, and the retry must show the new status. A
     * controller that builds the answer itself (status "new") would hide what the order became.
     */
    public static void assertReplayReturnsStored(String op, Send send, BiConsumer<String, String> setStatus) {
        String key = "http-key-replay";
        String storedStatus = "shipped";
        Response first = send.send(ALICE, key, 0);
        assertEquals(
                201,
                first.status(),
                "BE-010: " + op + " returned " + first.status() + ", want 201; the test doesn't exercise the write");
        setStatus.accept(first.id(), storedStatus);
        Response again = send.send(ALICE, key, 0);
        assertTrue(
                again.id().equals(first.id()) && again.orderStatus().equals(storedStatus),
                "BE-010: retrying " + op + " returned order " + again.id() + " with status \"" + again.orderStatus()
                        + "\", want order " + first.id() + " with its stored status \"" + storedStatus
                        + "\": answer a retry with the stored row");
    }

    /** A reused key with a different body is a client bug, not a retry. */
    private static void assertBodyMismatch(String op, Send send, ToIntFunction<String> stored, String firstId) {
        Response mismatch = send.send(ALICE, "http-key-1", 1);
        assertEquals(
                422,
                mismatch.status(),
                "BE-012: " + op + " with a reused Idempotency-Key and a different body returned " + mismatch.status()
                        + ", want 422; store a fingerprint of the request with the key and compare it");
        int rows = stored.applyAsInt("http-key-1");
        assertEquals(
                1,
                rows,
                "BE-012: " + op + " with a reused key and a different body left " + rows + " rows for the key, want 1");
        Response again = send.send(ALICE, "http-key-1", 0);
        assertEquals(
                firstId,
                again.id(),
                "BE-012: after a mismatched body, " + op + " with the original body returned " + again.id() + ", want "
                        + firstId);
    }

    /**
     * Bob reuses Alice's key with another body: he must get his own new order, not hers and not a
     * 422 that reveals her key exists.
     */
    private static void assertCallerScope(String op, Send send, String alicesId) {
        Response bob = send.send(BOB, "http-key-1", 1);
        assertTrue(
                bob.status() < 300,
                "BE-013: " + op + " as another caller with an Idempotency-Key Alice used returned " + bob.status()
                        + ", want 2xx; scope keys to the caller");
        assertNotEquals(
                alicesId,
                bob.id(),
                "BE-013: " + op + " as another caller with Alice's Idempotency-Key returned Alice's result " + bob.id()
                        + "; scope keys to the caller");
        Response again = send.send(BOB, "http-key-1", 1);
        assertEquals(
                bob.id(),
                again.id(),
                "BE-013: repeating " + op + " as Bob created a second result (" + bob.id() + ", then " + again.id()
                        + ")");
    }

    /**
     * Sends one request CONCURRENT_RETRIES times at once, as a client that retries on timeout would:
     * all must succeed with one result and one row stored.
     */
    private static void assertConcurrentRetries(String op, Send send, ToIntFunction<String> stored) {
        String key = "http-key-concurrent";
        List<Response> results = concurrently(Collections.nCopies(CONCURRENT_RETRIES, () -> send.send(ALICE, key, 0)));
        List<Integer> failed = results.stream()
                .map(Response::status)
                .filter(status -> status >= 300)
                .toList();
        assertTrue(
                failed.isEmpty(),
                "BE-011: " + CONCURRENT_RETRIES + " concurrent " + op + " requests with one Idempotency-Key: "
                        + failed.size() + " failed (status " + failed
                        + "). A retry racing the first request must get its result, not an error: use INSERT ... ON CONFLICT, not check-then-insert.");
        long distinct = results.stream().map(Response::id).distinct().count();
        assertEquals(
                1,
                distinct,
                "BE-011: " + CONCURRENT_RETRIES + " concurrent " + op + " requests with one Idempotency-Key returned "
                        + distinct + " different results");
        int rows = stored.applyAsInt(key);
        assertEquals(
                1,
                rows,
                "BE-011: " + CONCURRENT_RETRIES + " concurrent " + op + " requests with one Idempotency-Key stored "
                        + rows + " rows, want 1");
    }

    /** Sends POST {@code path} with a JSON body through MockMvc and reads the {@code id} and {@code status} fields. */
    public static Response post(MockMvc mvc, String path, String caller, String key, int variant) {
        var request = MockMvcRequestBuilders.post(path)
                .contentType("application/json")
                .content(body(variant))
                .header("X-User-Id", caller);
        if (key != null) {
            request.header("Idempotency-Key", key);
        }
        Reply reply = perform(mvc, request);
        return new Response(reply.status(), idOf(reply.body()), statusOf(reply.body()));
    }

    /** The single-flight probe's advisory lock id: one no real job uses, so it never meets a real job's lock. */
    public static final long PROBE_LOCK = 7_300_001L;

    /** The job name the single-flight probe reports under. */
    public static final String PROBE_JOB = "single-flight probe";

    /** The owner of the one order the probe's work deletes. */
    public static final String PROBE_OWNER = "single-flight-probe";

    /** Stores the one order the single-flight probe's work deletes. */
    public static void seedProbe(JdbcClient jdbc) {
        new OrderRepository(jdbc).create(PROBE_OWNER, "probe", "fingerprint", 1);
    }

    /** How many of the probe's orders are still there: 1 before its work runs, 0 after. */
    public static int probePending(JdbcClient jdbc) {
        return jdbc.sql("SELECT count(*) FROM orders WHERE owner_id = :owner")
                .param("owner", PROBE_OWNER)
                .query(Integer.class)
                .single();
    }

    /**
     * A scheduled job takes its advisory lock: while another session holds it, a run skips and
     * changes nothing; with it free, the run works; and afterwards no session holds it. Checked
     * through pg_locks, not a try-lock: advisory locks are re-entrant per session, so a try from a
     * pool can land on the session that leaked the lock and succeed.
     */
    public static void assertSingleFlight(
            String job, DataSource dataSource, long lockId, Runnable seed, IntSupplier pending, BooleanSupplier run) {
        seed.run();
        try (Connection other = dataSource.getConnection()) {
            JdbcClient held = JdbcClient.create(new SingleConnectionDataSource(other, true));
            assertTrue(
                    held.sql("SELECT pg_try_advisory_lock(:id)")
                            .param("id", lockId)
                            .query(Boolean.class)
                            .single(),
                    "BE-015: lock " + lockId + " was already held before " + job + " ran");
            assertTrue(
                    !run.getAsBoolean(),
                    "BE-015: " + job + " ran while another instance held its advisory lock " + lockId
                            + "; take pg_try_advisory_lock first and skip when it's taken");
            int untouched = pending.getAsInt();
            assertEquals(
                    1,
                    untouched,
                    "BE-015: " + job + " changed data while another instance held its lock (" + untouched
                            + " rows left of 1)");
            held.sql("SELECT pg_advisory_unlock(:id)")
                    .param("id", lockId)
                    .query(Boolean.class)
                    .single();
        } catch (SQLException e) {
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
        assertEquals(
                0,
                holders,
                "BE-015: " + job + " finished but its advisory lock " + lockId + " is still held by " + holders
                        + " session(s): every later run would skip. Unlock on the same connection, even on error");
    }

    /**
     * One list response, as {@link #assertPageBounds} sees it: the rows' keys (an id or a code) and
     * the cursor, as text, so integer and string cursors page the same way.
     */
    public record PageResponse(int status, List<String> ids, String nextAfter) {}

    /** Sends GET path?query through MockMvc as caller and reads the order ids and nextAfter. */
    public static PageResponse getPage(MockMvc mvc, String path, String caller, String query) {
        return getPageAs(mvc, path, query, "id", Map.of("X-User-Id", caller));
    }

    private static final Pattern NEXT_AFTER = Pattern.compile("\"nextAfter\":(?:\"([^\"]*)\"|(\\d+))");

    /** Sends GET path?query through MockMvc with headers and reads each item's key and nextAfter. */
    public static PageResponse getPageAs(
            MockMvc mvc, String path, String query, String key, Map<String, String> headers) {
        var request = MockMvcRequestBuilders.get(path + "?" + query);
        headers.forEach(request::header);
        Reply reply = perform(mvc, request);
        List<String> keys = new ArrayList<>();
        if (reply.status() == 200) {
            Matcher keyMatcher =
                    Pattern.compile("\"" + key + "\":(?:\"([^\"]*)\"|(\\d+))").matcher(reply.body());
            while (keyMatcher.find()) {
                keys.add(matchedValue(keyMatcher));
            }
        }
        Matcher nextMatcher = NEXT_AFTER.matcher(reply.body());
        String next = nextMatcher.find() ? matchedValue(nextMatcher) : null;
        return new PageResponse(reply.status(), keys, next);
    }

    /** A JSON value the pattern matched: group 1 for a string, group 2 for a number. */
    private static String matchedValue(Matcher matcher) {
        return matcher.group(1) != null ? matcher.group(1) : matcher.group(2);
    }

    /** The region seedRegions puts the others under. */
    public static final String SEED_ROOT = "pg";

    /**
     * Replaces the regions tree with regionCount regions a region admin covering SEED_ROOT sees:
     * SEED_ROOT and regionCount - 1 children.
     */
    public static void seedRegions(JdbcClient jdbc, int regionCount) {
        jdbc.sql("TRUNCATE payments, order_items, orders, regions").update();
        jdbc.sql("INSERT INTO regions (code, parent) VALUES (:r, NULL)")
                .param("r", SEED_ROOT)
                .update();
        jdbc.sql(
                        "INSERT INTO regions (code, parent) SELECT :r || '-' || lpad(i::text, 4, '0'), :r FROM generate_series(1, :n - 1) AS i")
                .param("r", SEED_ROOT)
                .param("n", regionCount)
                .update();
    }

    /** The headers of a region admin covering scopes (none = no region header). */
    public static Map<String, String> regionAdmin(List<String> scopes) {
        Map<String, String> headers =
                new HashMap<>(Map.of("X-User-Id", "rae", "X-User-Roles", CallerInterceptor.ROLE_REGION_ADMIN));
        if (!scopes.isEmpty()) {
            headers.put("X-User-Region", String.join(",", scopes));
        }
        return headers;
    }

    /** Adds a new region under parent, as another admin would, and returns its code. */
    public static Function<String, String> createRegionIn(JdbcClient jdbc) {
        var created = new AtomicInteger();
        return parent -> {
            String code = parent + "-rs" + created.incrementAndGet();
            jdbc.sql("INSERT INTO regions (code, parent) VALUES (:c, :p)")
                    .param("c", code)
                    .param("p", parent)
                    .update();
            return code;
        };
    }

    /** Empties the order tables and stores orderCount of Alice's orders without items. */
    public static void seedOrders(JdbcClient jdbc, int orderCount) {
        reset(jdbc);
        jdbc.sql("INSERT INTO orders (status, owner_id) SELECT 'new', :owner FROM generate_series(1, :n)")
                .param("owner", ALICE)
                .param("n", orderCount)
                .update();
    }

    /**
     * A list endpoint is paged. With more rows than the maximum page: no limit returns the default
     * page size; limit=max returns max; limit above max, zero, negative or not a number, a cursor
     * that can't be one (after=-1) are a 4xx (not silently "everything"); and following nextAfter
     * with limit=max visits every row exactly once and ends.
     */
    public static void assertPageBounds(
            String op, int maxSize, int defaultSize, IntConsumer seed, Function<String, PageResponse> get) {
        int total = maxSize + 50;
        seed.accept(total);
        PageResponse defaultPage = get.apply("");
        assertTrue(
                defaultPage.status() == 200 && defaultPage.ids().size() == defaultSize,
                "BE-016: " + op + " without limit returned " + defaultPage.status() + " with "
                        + defaultPage.ids().size() + " rows, want 200 with the default page of " + defaultSize
                        + "; never return the whole table by default");
        PageResponse max = get.apply("limit=" + maxSize);
        assertTrue(
                max.status() == 200 && max.ids().size() == maxSize,
                "BE-016: " + op + " with limit=" + maxSize + " returned " + max.status() + " with "
                        + max.ids().size() + " rows, want 200 with " + maxSize);
        for (String query : List.of("limit=" + (maxSize + 1), "limit=0", "limit=-1", "limit=abc", "after=-1")) {
            PageResponse refused = get.apply(query);
            assertTrue(
                    refused.status() >= 400 && refused.status() <= 499,
                    "BE-016: " + op + " with " + query + " returned " + refused.status() + " with "
                            + refused.ids().size() + " rows, want 4xx; reject a page outside 1.." + maxSize
                            + " and a cursor the operation can't have issued");
        }
        Set<String> seen = new HashSet<>();
        String query = "limit=" + maxSize;
        for (int i = 0; i < total / maxSize + 2; i++) {
            PageResponse page = get.apply(query);
            assertEquals(
                    200,
                    page.status(),
                    "BE-016: " + op + " with " + query + " returned " + page.status() + " while paging");
            for (String id : page.ids()) {
                assertTrue(
                        seen.add(id),
                        "BE-016: paging " + op + " returned row " + id + " twice; the cursor must move past every row");
            }
            if (page.nextAfter() == null) {
                break;
            }
            query = "limit=" + maxSize + "&after=" + URLEncoder.encode(page.nextAfter(), StandardCharsets.UTF_8);
        }
        assertEquals(
                total,
                seen.size(),
                "BE-016: following nextAfter through " + op + " visited " + seen.size() + " of " + total + " rows");
    }

    /** One route a set of controllers serves. */
    public record Route(String method, String path) {}

    private static final Pattern PARAM = Pattern.compile("\\{[^}]+}");

    /** The routes the given controllers declare, from their (merged) @RequestMapping annotations. */
    public static List<Route> routesOf(Class<?>... controllers) {
        List<Route> out = new ArrayList<>();
        for (Class<?> controller : controllers) {
            var base = AnnotatedElementUtils.findMergedAnnotation(controller, RequestMapping.class);
            String prefix = base == null || base.path().length == 0 ? "" : base.path()[0];
            for (var method : controller.getDeclaredMethods()) {
                var mapping = AnnotatedElementUtils.findMergedAnnotation(method, RequestMapping.class);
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
        try (var in = Files.newInputStream(Path.of(specFile))) {
            doc = new Yaml().load(in);
        } catch (IOException e) {
            throw new IllegalStateException("read " + specFile, e);
        }
        Object global = doc.get("security");
        Map<String, SpecOp> ops = new HashMap<>();
        ((Map<String, Map<String, Map<String, Object>>>) doc.get("paths"))
                .forEach((path, methods) -> methods.forEach((method, op) -> {
                    Object security = op.containsKey("security") ? op.get("security") : global;
                    Object roles = op.getOrDefault("x-roles", List.of());
                    ops.put(
                            method.toUpperCase(Locale.ROOT) + " "
                                    + PARAM.matcher(path).replaceAll("{}"),
                            new SpecOp(
                                    security instanceof List<?> requirements && !requirements.isEmpty(),
                                    ((List<?>) roles)
                                            .stream().map(String::valueOf).toList()));
                }));
        return ops;
    }

    /**
     * The app serves only what the spec lists, and guards it: every served route is an operation in
     * specFile, every operation is served, and every operation that needs a caller answers an
     * anonymous request with 401.
     */
    public static void assertRouteCoverage(
            String specFile, List<Route> routes, ToIntBiFunction<String, String> anonymous) {
        Map<String, SpecOp> ops = specOperations(specFile);
        Set<String> served = new HashSet<>();
        List<String> problems = new ArrayList<>();
        for (Route route : routes) {
            String key = route.method() + " " + PARAM.matcher(route.path()).replaceAll("{}");
            served.add(key);
            if (!ops.containsKey(key)) {
                problems.add(key + " is served but is not in " + specFile
                        + ": document it, with its security, or remove it");
            }
            if (!ops.containsKey(key) || ops.get(key).protectedOp()) {
                int status = anonymous.applyAsInt(
                        route.method(), PARAM.matcher(route.path()).replaceAll("1"));
                if (status != 401) {
                    problems.add(route.method() + " " + route.path() + " answered an anonymous request with " + status
                            + ", want 401");
                }
            }
        }
        ops.keySet().stream()
                .filter(key -> !served.contains(key))
                .forEach(key -> problems.add(key + " is in " + specFile + " but the app doesn't serve it"));
        assertTrue(problems.isEmpty(), "BE-017: " + String.join("; ", problems));
    }

    /** Whether a response to {@code caller} about {@code id} contained that resource. */
    public record Probe(int status, boolean sees) {}

    /**
     * An operation never shows one caller another's data. Alice creates a resource and must see it;
     * Bob must not, and his answer for her id must equal his answer for an id that doesn't exist, so
     * he can't learn that it does.
     */
    public static void assertOwnerScoped(
            String op, Function<String, String> create, BiFunction<String, String, Probe> probe) {
        String id = create.apply(ALICE);
        Probe own = probe.apply(ALICE, id);
        assertTrue(
                own.status() < 300 && own.sees(),
                "BE-018: " + op + " as the owner returned " + own.status() + " without her resource " + id
                        + "; the test doesn't exercise the operation");
        Probe bob = probe.apply(BOB, id);
        assertTrue(
                !bob.sees(),
                "BE-018: " + op + " as another caller returned the owner's resource " + id + "; filter by the caller");
        Probe missing = probe.apply(BOB, "999999999");
        assertEquals(
                missing.status(),
                bob.status(),
                "BE-018: " + op + " as another caller answered " + bob.status() + " for the owner's id but "
                        + missing.status() + " for a missing one: the difference tells him the id exists;"
                        + " answer both the same (404)");
    }

    /** Sends request through mvc and reports whether a 200 answer is the resource {@code id}. */
    private static Probe probe(MockMvc mvc, MockHttpServletRequestBuilder request, String id) {
        Reply reply = perform(mvc, request);
        return new Probe(
                reply.status(), reply.status() == 200 && idOf(reply.body()).equals(id));
    }

    /** Sends GET path as caller through MockMvc and returns the status and whether it is resource id. */
    public static Probe getAs(MockMvc mvc, String path, String caller, String id) {
        return probe(mvc, MockMvcRequestBuilders.get(path).header("X-User-Id", caller), id);
    }

    /** Sends an anonymous request through MockMvc and returns the status. */
    public static int anonymous(MockMvc mvc, String method, String path) {
        return perform(mvc, MockMvcRequestBuilders.request(HttpMethod.valueOf(method), path))
                .status();
    }

    /** Sends method path as a signed-in caller holding roles; returns the status. */
    @FunctionalInterface
    public interface AuthedSend {
        int send(String method, String path, List<String> roles);
    }

    /**
     * Every route enforces exactly the roles the spec lists in x-roles. For each protected
     * operation: a caller with no roles gets 403 when x-roles is non-empty, and doesn't when it is
     * empty; a caller holding the roles gets neither 401 nor 403.
     */
    public static void assertRoleCoverage(String specFile, List<Route> routes, AuthedSend authed) {
        Map<String, SpecOp> ops = specOperations(specFile);
        List<String> problems = new ArrayList<>();
        for (Route route : routes) {
            SpecOp op =
                    ops.get(route.method() + " " + PARAM.matcher(route.path()).replaceAll("{}"));
            if (op == null || !op.protectedOp()) {
                continue;
            }
            String path = PARAM.matcher(route.path()).replaceAll("1");
            int without = authed.send(route.method(), path, List.of());
            if (!op.roles().isEmpty() && without != 403) {
                problems.add(route.method() + " " + route.path() + " requires " + op.roles()
                        + " but a caller without them got " + without + ", want 403");
            }
            if (op.roles().isEmpty() && without == 403) {
                problems.add(
                        route.method() + " " + route.path() + " refused a caller with 403 though its x-roles is empty");
            }
            int with = authed.send(route.method(), path, op.roles());
            if (with == 401 || with == 403) {
                problems.add(route.method() + " " + route.path() + " refused a caller holding " + op.roles() + " with "
                        + with);
            }
        }
        assertTrue(problems.isEmpty(), "BE-019: " + String.join("; ", problems));
    }

    /** Sends method path through MockMvc as caller "carol" holding roles; returns the status. */
    public static int authedAs(MockMvc mvc, String method, String path, List<String> roles) {
        return perform(
                        mvc,
                        MockMvcRequestBuilders.request(HttpMethod.valueOf(method), path)
                                .header("X-User-Id", "carol")
                                .header("X-User-Roles", String.join(",", roles)))
                .status();
    }

    /**
     * An operation shows only rows whose scope attribute lies in the caller's scope: one of the
     * caller's values, or below one of them in the hierarchy (eu → eu-west, eu-central; us →
     * us-east). A row in eu-west is visible to callers scoped to eu-west, eu (its parent) and [us,
     * eu-west] (any of several); it stays hidden from eu-central, us, an unknown region and a caller
     * with no scope, and a row in eu stays hidden from eu-west (scope reaches down, never up). Hidden
     * answers equal the answer for a row that doesn't exist.
     */
    public static void assertRowScoped(
            String op, Function<String, String> create, BiFunction<List<String>, String, Probe> probe) {
        String row = create.apply("eu-west");
        record Seen(List<String> scopes, String why) {}
        for (Seen seen : List.of(
                new Seen(List.of("eu-west"), "the row's own region"),
                new Seen(List.of("eu"), "the parent region: a scope includes its sub-regions"),
                new Seen(List.of("us", "eu-west"), "several regions: check every one, not just the first"))) {
            Probe answer = probe.apply(seen.scopes(), row);
            assertTrue(
                    answer.status() < 300 && answer.sees(),
                    "BE-020: " + op + " hid row " + row + " (region eu-west) from a caller scoped to " + seen.scopes()
                            + " (" + seen.why() + "); got " + answer.status());
        }
        String parentRow = create.apply("eu");
        record Hidden(List<String> scopes, String id, String why) {}
        for (Hidden hidden : List.of(
                new Hidden(List.of("eu-central"), row, "a sibling region"),
                new Hidden(List.of("us"), row, "another region"),
                new Hidden(List.of("eu-west-9"), row, "an unknown region"),
                new Hidden(List.of(), row, "no scope at all: a missing claim must mean nothing, not everything"),
                new Hidden(
                        List.of("eu-west"),
                        parentRow,
                        "a sub-region of the row's region: scope reaches down, never up"))) {
            Probe answer = probe.apply(hidden.scopes(), hidden.id());
            assertTrue(
                    !answer.sees(),
                    "BE-020: " + op + " showed row " + hidden.id() + " to a caller scoped to " + hidden.scopes() + " ("
                            + hidden.why() + ")");
            Probe missing = probe.apply(hidden.scopes(), "999999999");
            assertEquals(
                    missing.status(),
                    answer.status(),
                    "BE-020: " + op + " answered a caller scoped to " + hidden.scopes() + " " + answer.status()
                            + " for row " + hidden.id() + " but " + missing.status()
                            + " for a missing one: the difference reveals the row");
        }
    }

    /** Stores one of Alice's orders and assigns it to region, as fulfilment would. */
    public static Function<String, String> createInRegion(JdbcClient jdbc) {
        AtomicInteger created = new AtomicInteger();
        return region -> String.valueOf(jdbc.sql("INSERT INTO orders (status, owner_id, region, idempotency_key)"
                        + " VALUES ('new', :owner, :r, :k) RETURNING id")
                .param("owner", ALICE)
                .param("r", region)
                .param("k", "region-key-" + created.incrementAndGet())
                .query(Long.class)
                .single());
    }

    /** Asks GET /support/orders/{id} as a support agent covering scopes (none = no header). */
    public static Probe supportProbe(MockMvc mvc, List<String> scopes, String id) {
        var request = MockMvcRequestBuilders.get("/support/orders/" + id)
                .header("X-User-Id", "sam")
                .header("X-User-Roles", CallerInterceptor.ROLE_SUPPORT);
        if (!scopes.isEmpty()) {
            request.header("X-User-Region", String.join(",", scopes));
        }
        return probe(mvc, request, id);
    }

    /** Restores the seed regions tree (migration V9). */
    public static void resetRegions(JdbcClient jdbc) {
        // orders reference regions (orders_region_fkey), so they go too.
        jdbc.sql("TRUNCATE payments, order_items, orders, regions").update();
        jdbc.sql("INSERT INTO regions (code, parent) VALUES ('eu', NULL), ('us', NULL)")
                .update();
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
    public static RegionApi regionApi(MockMvc mvc, JdbcClient jdbc) {
        return new RegionApi() {
            @Override
            public int send(String method, String code, String parent, List<String> scopes) {
                var request = MockMvcRequestBuilders.request(HttpMethod.valueOf(method), "/admin/regions/" + code)
                        .contentType("application/json");
                regionAdmin(scopes).forEach(request::header);
                if (parent != null) {
                    request.content("{\"parent\": \"" + parent + "\"}");
                }
                return perform(mvc, request).status();
            }

            @Override
            public String parent(String code) {
                return jdbc.sql("SELECT parent FROM regions WHERE code = :c")
                        .param("c", code)
                        .query(String.class)
                        .optional()
                        .orElse(null);
            }

            @Override
            public boolean exists(String code) {
                return jdbc.sql("SELECT count(*) FROM regions WHERE code = :c")
                                .param("c", code)
                                .query(Integer.class)
                                .single()
                        > 0;
            }

            @Override
            public void addOrder(String region) {
                jdbc.sql("INSERT INTO orders (status, owner_id, region) VALUES ('new', :owner, :r)")
                        .param("owner", ALICE)
                        .param("r", region)
                        .update();
            }
        };
    }

    /**
     * Writes keep the tree a tree, as an admin covering eu: moving a region under its own child or
     * itself is 409; deleting a region with sub-regions or orders is 409; refused writes change
     * nothing.
     */
    public static void assertTreeIntegrity(String putOp, String deleteOp, RegionApi api) {
        List<String> eu = List.of("eu");
        int setup = api.send("PUT", "eu-west-a", "eu-west", eu);
        assertEquals(
                201,
                setup,
                "BE-021: " + putOp + " of eu-west-a under eu-west returned " + setup
                        + ", want 201; can't set up the tree");
        for (String[] move : new String[][] {
            {"eu-west", "eu-west-a", "eu", "under its own child"}, {"eu-west-a", "eu-west-a", "eu-west", "under itself"}
        }) {
            int status = api.send("PUT", move[0], move[1], eu);
            assertEquals(
                    409,
                    status,
                    "BE-021: " + putOp + " moving " + move[0] + " " + move[3] + " returned " + status
                            + ", want 409: a region can't be its own ancestor");
            assertEquals(
                    move[2], api.parent(move[0]), "BE-021: the refused " + putOp + " moved " + move[0] + " anyway");
        }
        int withSubRegion = api.send("DELETE", "eu-west", null, eu);
        assertEquals(
                409,
                withSubRegion,
                "BE-021: " + deleteOp + " of eu-west, which has a sub-region, returned " + withSubRegion
                        + ", want 409");
        api.addOrder("eu-west-a");
        int withOrder = api.send("DELETE", "eu-west-a", null, eu);
        assertEquals(
                409,
                withOrder,
                "BE-021: " + deleteOp + " of eu-west-a, which has an order, returned " + withOrder + ", want 409");
        for (String code : List.of("eu-west", "eu-west-a")) {
            assertTrue(api.exists(code), "BE-021: the refused " + deleteOp + " deleted " + code + " anyway");
        }
    }

    /** One refused write of {@link #assertScopedWrites}: wantParent null = must not exist. */
    private record ScopedCase(
            String method, String code, String parent, List<String> scopes, String wantParent, String why) {}

    /**
     * A region admin writes only strictly below the regions they cover, as an admin covering
     * eu-west: writes outside the subtree, to the covered region itself, or by a caller covering
     * nothing are 404 (like a missing region) and change nothing.
     */
    public static void assertScopedWrites(String putOp, String deleteOp, RegionApi api) {
        List<String> west = List.of("eu-west");
        int created = api.send("PUT", "eu-west-b", "eu-west", west);
        assertTrue(
                created < 300,
                "BE-022: " + putOp + " of eu-west-b under eu-west by its admin returned " + created
                        + "; the test doesn't exercise the write");
        for (ScopedCase refused : List.of(
                new ScopedCase("PUT", "eu-central-b", "eu-central", west, null, "creating under a sibling region"),
                new ScopedCase("PUT", "eu-x", "eu", west, null, "creating under the covered region's parent"),
                new ScopedCase("PUT", "eu-west", "eu-central", west, "eu", "moving the covered region itself"),
                new ScopedCase("PUT", "eu-west-b", "eu-central", west, "eu-west", "moving a region out of the subtree"),
                new ScopedCase("DELETE", "eu-west", null, west, "eu", "deleting the covered region itself"),
                new ScopedCase("DELETE", "us-east", null, west, "us", "deleting another subtree's region"),
                new ScopedCase("PUT", "eu-west-c", "eu-west", List.of(), null, "a caller covering no region"))) {
            int status = api.send(refused.method(), refused.code(), refused.parent(), refused.scopes());
            assertEquals(
                    404,
                    status,
                    "BE-022: " + refused.method() + " " + refused.code() + " by a caller covering " + refused.scopes()
                            + " (" + refused.why() + ") returned " + status + ", want 404");
            assertEquals(
                    refused.wantParent() != null,
                    api.exists(refused.code()),
                    "BE-022: the refused " + refused.method() + " " + refused.code() + " (" + refused.why()
                            + ") changed whether it exists");
            if (refused.wantParent() != null) {
                assertEquals(
                        refused.wantParent(),
                        api.parent(refused.code()),
                        "BE-022: the refused " + refused.method() + " " + refused.code() + " (" + refused.why()
                                + ") moved it");
            }
        }
    }

    /**
     * A PUT and a DELETE can be repeated: the same PUT twice gives one region with the same parent
     * (201, then 200); a repeated DELETE is 404.
     */
    public static void assertNaturallyIdempotent(String putOp, String deleteOp, RegionApi api) {
        List<String> eu = List.of("eu");
        int first = api.send("PUT", "eu-west-n", "eu-west", eu);
        int again = api.send("PUT", "eu-west-n", "eu-west", eu);
        assertEquals(
                List.of(201, 200),
                List.of(first, again),
                "BE-023: repeating " + putOp + " returned " + first + " then " + again + ", want 201 then 200");
        assertEquals(
                "eu-west",
                api.parent("eu-west-n"),
                "BE-023: after repeating " + putOp + ", eu-west-n has the wrong parent");
        int firstDelete = api.send("DELETE", "eu-west-n", null, eu);
        int againDelete = api.send("DELETE", "eu-west-n", null, eu);
        assertEquals(
                List.of(204, 404),
                List.of(firstDelete, againDelete),
                "BE-023: repeating " + deleteOp + " returned " + firstDelete + " then " + againDelete
                        + ", want 204 then 404");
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
    private static List<Integer> race(Supplier<Integer> first, Supplier<Integer> second) {
        return concurrently(List.of(first, second));
    }

    /**
     * Racing writes can't break the tree, as an admin covering eu, over a few rounds: two regions
     * moved under each other at the same moment (at most one succeeds, no cycle remains), and a
     * region deleted while a child is created under it (no orphan, no 5xx: the losing request gets
     * 404 or 409).
     */
    public static void assertConcurrentTreeWrites(String putOp, String deleteOp, RegionApi api) {
        List<String> eu = List.of("eu");
        for (int i = 0; i < 3; i++) {
            String a = "eu-west-r" + i + "a";
            String b = "eu-west-r" + i + "b";
            api.send("PUT", a, "eu-west", eu);
            api.send("PUT", b, "eu-west", eu);
            List<Integer> moves = race(() -> api.send("PUT", a, b, eu), () -> api.send("PUT", b, a, eu));
            assertTrue(
                    !(moves.get(0) < 300 && moves.get(1) < 300),
                    "BE-024: racing " + putOp + " of " + a + " under " + b + " and " + b + " under " + a
                            + " both succeeded (" + moves + "); check and write inside one tree lock");
            assertTrue(
                    reachesRoot(api, a) && reachesRoot(api, b),
                    "BE-024: racing " + putOp + " left a cycle between " + a + " and " + b);
            String c = "eu-west-r" + i + "c";
            String child = "eu-west-r" + i + "c1";
            api.send("PUT", c, "eu-west", eu);
            List<Integer> both = race(() -> api.send("DELETE", c, null, eu), () -> api.send("PUT", child, c, eu));
            assertTrue(
                    !api.exists(child) || reachesRoot(api, child),
                    "BE-024: racing " + deleteOp + " and " + putOp + " left " + child + " orphaned");
            List<Integer> statuses = new ArrayList<>(moves);
            statuses.addAll(both);
            assertTrue(
                    statuses.stream().allMatch(status -> status < 500),
                    "BE-024: racing tree writes answered " + statuses + "; a lost race is 404 or 409, never 5xx");
        }
    }

    /** PUT and DELETE /admin/root-regions/{code} as a region-root-admin, returning the status. */
    public interface RootApi {
        int put(String code);

        int delete(String code);
    }

    /** Drives /admin/root-regions through mvc as a region-root-admin. */
    public static RootApi rootApi(MockMvc mvc) {
        return new RootApi() {
            @Override
            public int put(String code) {
                return send(MockMvcRequestBuilders.put("/admin/root-regions/" + code));
            }

            @Override
            public int delete(String code) {
                return send(MockMvcRequestBuilders.delete("/admin/root-regions/" + code));
            }

            private int send(MockHttpServletRequestBuilder request) {
                return perform(
                                mvc,
                                request.header("X-User-Id", "rory")
                                        .header("X-User-Roles", CallerInterceptor.ROLE_REGION_ROOT_ADMIN))
                        .status();
            }
        };
    }

    /**
     * Creating and deleting top-level regions keeps the tree valid. A new root is 201, a repeat 200;
     * deleting an empty root is 204, then 404. A code that exists under a parent is 409 on create and
     * stays where it is; deleting a sub-region through the root endpoint is 404 and deletes nothing;
     * deleting a root with sub-regions or orders is 409. An invalid code is 400. Racing a root
     * creation against a region admin creating the same code, two root creations, and a root
     * deletion against a child being created under it, each end with one region, created once, no
     * orphan and no 5xx.
     */
    public static void assertRootRegionWrites(String putOp, String deleteOp, RootApi roots, RegionApi api) {
        assertEquals(201, roots.put("apac"), "BE-023: " + putOp + " of a new root apac didn't return 201");
        assertEquals(
                200,
                roots.put("apac"),
                "BE-023: repeating " + putOp + " of apac didn't return 200: a repeat changes nothing");
        assertTrue(
                api.exists("apac") && api.parent("apac") == null,
                "BE-023: after " + putOp + " apac is not a top-level region");
        int moved = roots.put("eu-west");
        assertEquals(
                409,
                moved,
                "BE-021: " + putOp + " of eu-west, which exists under eu, returned " + moved
                        + ", want 409: create-only, never move a region to the top");
        assertEquals(
                "eu",
                api.parent("eu-west"),
                "BE-021: the refused " + putOp + " moved eu-west to parent " + api.parent("eu-west"));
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
        for (String[] refused : new String[][] {{"eu", "it has sub-regions"}, {"ap-o", "it has orders"}}) {
            int status = roots.delete(refused[0]);
            assertEquals(
                    409,
                    status,
                    "BE-021: " + deleteOp + " of " + refused[0] + " returned " + status + ", want 409: " + refused[1]);
            assertTrue(
                    api.exists(refused[0]), "BE-021: the refused " + deleteOp + " deleted " + refused[0] + " anyway");
        }
        int sub = roots.delete("us-east");
        assertEquals(
                404,
                sub,
                "BE-021: " + deleteOp + " of us-east, a sub-region, returned " + sub
                        + ", want 404: the root endpoint deletes only top-level regions");
        assertTrue(api.exists("us-east"), "BE-021: " + deleteOp + " deleted the sub-region us-east");
    }

    private static void raceRoot(String putOp, RootApi roots, RegionApi api, int round) {
        String code = "ap-r" + round;
        String twin = "ap-t" + round;
        List<Integer> mixed = race(() -> roots.put(code), () -> api.send("PUT", code, "eu", List.of("eu")));
        List<Integer> twins = race(() -> roots.put(twin), () -> roots.put(twin));
        assertEquals(
                1,
                Collections.frequency(mixed, 201),
                "BE-024: racing " + putOp + " and putRegion of " + code + " created it "
                        + Collections.frequency(mixed, 201) + " times (" + mixed + "), want once");
        assertEquals(
                1,
                Collections.frequency(twins, 201),
                "BE-024: racing " + putOp + " of " + twin + " against itself created it "
                        + Collections.frequency(twins, 201) + " times (" + twins + "), want once");
        List<Integer> all = new ArrayList<>(mixed);
        all.addAll(twins);
        assertTrue(
                all.stream().allMatch(status -> status < 500),
                "BE-024: racing " + putOp + " answered " + all + "; a lost race is 200, 404 or 409, never 5xx");
    }

    private static void raceRootDelete(String deleteOp, RootApi roots, RegionApi api, int round) {
        String root = "ap-d" + round;
        String child = "ap-d" + round + "-c";
        roots.put(root);
        List<Integer> got = race(() -> roots.delete(root), () -> api.send("PUT", child, root, List.of(root)));
        assertTrue(
                !api.exists(child) || reachesRoot(api, child),
                "BE-024: racing " + deleteOp + " of " + root + " and creating " + child + " under it left " + child
                        + " orphaned");
        assertTrue(
                got.stream().allMatch(status -> status < 500),
                "BE-024: racing " + deleteOp + " answered " + got + "; a lost race is 404 or 409, never 5xx");
    }

    /**
     * A hierarchy filter on a row-scoped list narrows the caller's scope and never widens it, on
     * the seed tree (eu → eu-west, eu-central; us → us-east). list(scopes, query) sends the request
     * as a caller covering scopes (empty = none). With param=<region> the list holds exactly that
     * region's direct sub-regions the caller may see: no grandchildren, no siblings outside the
     * scope, nothing under a region outside it (answered exactly like a region that doesn't exist),
     * nothing for a caller without scope. An invalid value is a 4xx, and paging through a filtered
     * list visits each row once.
     */
    public static void assertScopedFilter(
            String op,
            String param,
            Function<String, String> create,
            BiFunction<List<String>, String, PageResponse> list) {
        String child = create.apply("eu-west");
        create.apply(child); // a grandchild of eu-west, which the filter must leave out
        Function<String, String> query = value -> param + "=" + value + "&limit=100";
        PageResponse direct = list.apply(List.of("eu"), query.apply("eu-west"));
        assertEquals(
                List.of(child),
                direct.ids(),
                op + " with " + param + "=eu-west returned " + direct.ids() + ", want only its direct sub-region ["
                        + child + "]");
        record Case(List<String> scopes, String value, List<String> want, String why) {}
        for (Case c : List.of(
                new Case(
                        List.of("eu-west"),
                        "eu",
                        List.of("eu-west"),
                        "a sibling outside the caller's scope (eu-central) must stay hidden"),
                new Case(List.of("eu-west"), "us", List.of(), "the children of a region outside the scope"),
                new Case(List.of(), "eu", List.of(), "a caller without scope sees nothing, filtered or not"))) {
            PageResponse page = list.apply(c.scopes(), query.apply(c.value()));
            assertTrue(
                    page.status() == 200 && page.ids().equals(c.want()),
                    "BE-020: " + op + " with " + param + "=" + c.value() + " as a caller covering " + c.scopes()
                            + " returned " + page.status() + " " + page.ids() + ", want 200 " + c.want() + ": "
                            + c.why());
        }
        int hidden = list.apply(List.of("eu-west"), query.apply("us")).status();
        int missing = list.apply(List.of("eu-west"), query.apply("zz-none")).status();
        assertEquals(
                missing,
                hidden,
                "BE-020: " + op + " answered " + hidden + " for " + param + "=us (outside the scope) but " + missing
                        + " for a region that doesn't exist: the difference reveals it");
        int invalid = list.apply(List.of("eu"), param + "=Not_A_Code").status();
        assertTrue(
                invalid >= 400 && invalid <= 499,
                op + " with an invalid " + param + " returned " + invalid + ", want 4xx");
        List<String> seen = new ArrayList<>();
        String pageQuery = param + "=eu&limit=1";
        for (int i = 0; i < 5; i++) {
            PageResponse page = list.apply(List.of("eu"), pageQuery);
            seen.addAll(page.ids());
            if (page.nextAfter() == null) {
                break;
            }
            pageQuery = param + "=eu&limit=1&after=" + page.nextAfter();
        }
        assertEquals(
                List.of("eu-central", "eu-west"),
                seen,
                "BE-016: paging " + op + " with " + param + "=eu one row at a time visited " + seen
                        + ", want [eu-central, eu-west]: the cursor must keep the filter");
    }

    /**
     * A depth filter on a row-scoped list counts levels from the caller's covered regions and never
     * widens the scope, on the seed tree (eu → eu-west, eu-central; us → us-east) with a child and a
     * grandchild added under eu-west. depth=0 is the covered regions; each step adds one level; a
     * caller covering eu-west never sees its parent or siblings; a region under two covered regions
     * is listed once; a caller without scope sees nothing. A negative, too large or non-integer
     * depth, or depth with parent, is a 4xx; paging keeps the filter. The scope cases come first:
     * the first failed assertion stops the test, and a leak must be reported as a scope failure.
     */
    public static void assertDepthFilter(
            String op,
            String param,
            Function<String, String> create,
            BiFunction<List<String>, String, PageResponse> list) {
        String child = create.apply("eu-west");
        String grandchild = create.apply(child);
        List<String> eu = List.of("eu");
        List<String> west = List.of("eu-west");
        record Case(List<String> scopes, int depth, List<String> want, String tag, String why) {}
        for (Case c : List.of(
                new Case(
                        west,
                        1,
                        List.of("eu-west", child),
                        "BE-020: ",
                        "depth counts down from the covered region; its parent and siblings stay hidden"),
                new Case(
                        west,
                        10,
                        List.of("eu-west", child, grandchild),
                        "BE-020: ",
                        "however deep, never above or beside the covered region"),
                new Case(
                        List.of("eu", "eu-west"),
                        1,
                        List.of("eu", "eu-central", "eu-west", child),
                        "BE-020: ",
                        "a region under two covered regions is listed once"),
                new Case(List.of(), 5, List.of(), "BE-020: ", "a caller without scope sees nothing, filtered or not"),
                new Case(eu, 0, List.of("eu"), "", "depth 0 is the covered regions themselves"),
                new Case(eu, 1, List.of("eu", "eu-central", "eu-west"), "", "one level below eu"),
                new Case(eu, 2, List.of("eu", "eu-central", "eu-west", child), "", "two levels below eu"),
                new Case(eu, 3, List.of("eu", "eu-central", "eu-west", child, grandchild), "", "three levels below eu"),
                new Case(
                        List.of("eu-west", "us"),
                        0,
                        List.of("eu-west", "us"),
                        "",
                        "every covered region is a starting point"))) {
            PageResponse page = list.apply(c.scopes(), param + "=" + c.depth() + "&limit=100");
            assertTrue(
                    page.status() == 200 && page.ids().equals(c.want()),
                    c.tag() + op + " with " + param + "=" + c.depth() + " as a caller covering " + c.scopes()
                            + " returned " + page.status() + " " + page.ids() + ", want 200 " + c.want() + ": "
                            + c.why());
        }
        for (String invalid : List.of(param + "=-1", param + "=11", param + "=abc", param + "=1&parent=eu")) {
            int status = list.apply(eu, invalid).status();
            assertTrue(status >= 400 && status <= 499, op + " with " + invalid + " returned " + status + ", want 4xx");
        }
        List<String> seen = new ArrayList<>();
        String query = param + "=1&limit=1";
        for (int i = 0; i < 6; i++) {
            PageResponse page = list.apply(eu, query);
            seen.addAll(page.ids());
            if (page.nextAfter() == null) {
                break;
            }
            query = param + "=1&limit=1&after=" + page.nextAfter();
        }
        assertEquals(
                List.of("eu", "eu-central", "eu-west"),
                seen,
                "BE-016: paging " + op + " with " + param + "=1 one row at a time visited " + seen
                        + ", want [eu, eu-central, eu-west]: the cursor must keep the filter");
    }

    /**
     * Orders {code, parent} rows the way listRegions' sort does: by code, or by parent then code; a
     * leading "-" reverses the whole order.
     */
    private static List<String> sortedCodes(List<String[]> rows, String sort) {
        Comparator<String[]> byCode = Comparator.comparing(row -> row[0]);
        Comparator<String[]> order = sort.replaceFirst("^-", "").equals("parent")
                ? Comparator.<String[], String>comparing(row -> row[1]).thenComparing(byCode)
                : byCode;
        if (sort.startsWith("-")) {
            order = order.reversed();
        }
        return rows.stream().sorted(order).map(row -> row[0]).toList();
    }

    /**
     * Every order of a sortable list pages correctly, on the seed tree with two children added under
     * eu-west (so the parent order has ties to break), as a caller covering eu and us. Each of code,
     * -code, parent and -parent returns the rows in that order, and following nextAfter two rows at a
     * time visits the same rows in the same order, each once. No sort means code. An unknown sort, a
     * cursor that isn't one, and a cursor from another order are 4xx. Sorting never shows a caller
     * covering eu-west more than its subtree, checked first.
     */
    public static void assertSortedPaging(
            String op,
            String param,
            Function<String, String> create,
            BiFunction<List<String>, String, PageResponse> list) {
        String a = create.apply("eu-west");
        String b = create.apply("eu-west");
        List<String[]> rows = List.of(
                new String[] {"eu", ""},
                new String[] {"eu-central", "eu"},
                new String[] {"eu-west", "eu"},
                new String[] {"us", ""},
                new String[] {"us-east", "us"},
                new String[] {a, "eu-west"},
                new String[] {b, "eu-west"});
        List<String[]> west =
                List.of(new String[] {"eu-west", "eu"}, new String[] {a, "eu-west"}, new String[] {b, "eu-west"});
        List<String> scoped =
                list.apply(List.of("eu-west"), param + "=-parent&limit=100").ids();
        assertEquals(
                sortedCodes(west, "-parent"),
                scoped,
                "BE-020: " + op + " with " + param + "=-parent as a caller covering [eu-west] returned " + scoped
                        + ": sorting must not widen the scope");
        List<String> both = List.of("eu", "us");
        for (String sort : List.of("code", "-code", "parent", "-parent")) {
            List<String> want = sortedCodes(rows, sort);
            List<String> full =
                    list.apply(both, param + "=" + sort + "&limit=100").ids();
            assertEquals(
                    want,
                    full,
                    "BE-016: " + op + " with " + param + "=" + sort + " returned " + full + ", want " + want);
            List<String> seen = new ArrayList<>();
            String query = param + "=" + sort + "&limit=2";
            for (int i = 0; i < 10; i++) {
                PageResponse page = list.apply(both, query);
                seen.addAll(page.ids());
                if (page.nextAfter() == null) {
                    break;
                }
                query = param + "=" + sort + "&limit=2&after=" + page.nextAfter();
            }
            assertEquals(
                    want,
                    seen,
                    "BE-016: paging " + op + " with " + param + "=" + sort + " two rows at a time visited " + seen
                            + ", want " + want
                            + ": the cursor must carry the sort key and compare in the sort's direction");
        }
        List<String> defaultOrder = list.apply(both, "limit=100").ids();
        assertEquals(
                sortedCodes(rows, "code"),
                defaultOrder,
                "BE-016: " + op + " without " + param + " returned " + defaultOrder + ", want code order");
        String first = list.apply(both, param + "=-code&limit=2").nextAfter();
        assertTrue(first != null, "BE-016: " + op + " with " + param + "=-code&limit=2 returned no nextAfter");
        for (String query :
                List.of(param + "=name", param + "=code&after=not-a-cursor", param + "=code&limit=2&after=" + first)) {
            int status = list.apply(both, query).status();
            assertTrue(
                    status >= 400 && status <= 499,
                    "BE-016: " + op + " with " + query + " returned " + status
                            + ", want 4xx: a cursor works only with the order that issued it");
        }
    }

    /**
     * A keyword search matches literally and stays in scope, on the seed tree with two children added
     * under eu-west, as a caller covering eu and us. First the scope: a caller covering eu-west
     * searching "eu" sees only eu-west and its children, and a caller without scope nothing. Then the
     * literal match: "_", "%", "e_" and a backslash match no code, because none contains them; a
     * search built with LIKE '%' || q || '%' would treat them as wildcards. Then the plain
     * behaviour: substrings, case ignored, an empty keyword or one over 30 characters is a 4xx, and
     * paging keeps the search.
     */
    public static void assertSearchFilter(
            String op,
            String param,
            Function<String, String> create,
            BiFunction<List<String>, String, PageResponse> list) {
        String a = create.apply("eu-west");
        String b = create.apply("eu-west");
        List<String> both = List.of("eu", "us");
        record Case(String tag, List<String> scopes, String keyword, List<String> want, String why) {}
        String literal = "no code contains it; the keyword must match literally, not as a LIKE pattern";
        for (Case c : List.of(
                new Case(
                        "BE-020: ",
                        List.of("eu-west"),
                        "eu",
                        List.of("eu-west", a, b),
                        "a search stays inside the caller's subtree"),
                new Case("BE-020: ", List.of(), "eu", List.of(), "a caller without scope finds nothing"),
                new Case("BE-025: ", both, "_", List.of(), literal),
                new Case("BE-025: ", both, "%", List.of(), literal),
                new Case("BE-025: ", both, "e_", List.of(), literal),
                new Case("BE-025: ", both, "\\", List.of(), literal),
                new Case("", both, "west", List.of("eu-west", a, b), "a substring of the code"),
                new Case("", both, "EAST", List.of("us-east"), "case is ignored"),
                new Case("", both, "zzz", List.of(), "nothing matches"))) {
            PageResponse page = list.apply(
                    c.scopes(), param + "=" + URLEncoder.encode(c.keyword(), StandardCharsets.UTF_8) + "&limit=100");
            assertTrue(
                    page.status() == 200 && page.ids().equals(c.want()),
                    c.tag() + op + " with " + param + "=\"" + c.keyword() + "\" as a caller covering " + c.scopes()
                            + " returned " + page.status() + " " + page.ids() + ", want 200 " + c.want() + ": "
                            + c.why());
        }
        for (String invalid : List.of("", "a".repeat(31))) {
            int status = list.apply(both, param + "=" + invalid).status();
            assertTrue(
                    status >= 400 && status <= 499,
                    op + " with a " + invalid.length() + "-character " + param + " returned " + status
                            + ", want 4xx: the spec allows 1 to 30");
        }
        List<String> seen = new ArrayList<>();
        String query = param + "=eu&limit=2";
        for (int i = 0; i < 10; i++) {
            PageResponse page = list.apply(both, query);
            seen.addAll(page.ids());
            if (page.nextAfter() == null) {
                break;
            }
            query = param + "=eu&limit=2&after=" + page.nextAfter();
        }
        assertEquals(
                List.of("eu", "eu-central", "eu-west", a, b),
                seen,
                "BE-016: paging " + op + " with " + param + "=eu two rows at a time visited " + seen
                        + ": the cursor must keep the search");
    }

    /** Posts a payment for orderId to /payments as the payment processor; variant 1 changes the amount. */
    public static BiFunction<String, Integer, Response> sendPayment(MockMvc mvc, long orderId) {
        return (ref, variant) -> {
            Reply reply = perform(
                    mvc,
                    MockMvcRequestBuilders.post("/payments")
                            .header("X-User-Id", "psp")
                            .header("X-User-Roles", CallerInterceptor.ROLE_PAYMENT_PROCESSOR)
                            .contentType("application/json")
                            .content("{\"paymentRef\":\"" + ref + "\",\"orderId\":" + orderId + ",\"amount\":"
                                    + (100 + variant) + "}"));
            return new Response(reply.status(), reply.status() < 300 ? idOf(reply.body()) : "", "");
        };
    }

    /** Counts the payments with a payment_ref. */
    public static ToIntFunction<String> storedPayments(JdbcClient jdbc) {
        return ref -> jdbc.sql("SELECT count(*) FROM payments WHERE payment_ref = :r")
                .param("r", ref)
                .query(Integer.class)
                .single();
    }

    /**
     * A POST deduplicated on a natural key (x-natural-key) can be repeated safely. send(key, variant)
     * posts with that key; variants 0 and 1 differ in a field other than the key. The first request
     * creates (201); the same request again returns the same resource (200), nothing new stored; the
     * key with another body is refused (409 or 422); CONCURRENT_RETRIES concurrent first requests
     * with a new key create it once, all 2xx with one id; another key is another resource.
     */
    public static void assertNaturalKeyDedup(
            String op, BiFunction<String, Integer, Response> send, ToIntFunction<String> stored) {
        Response first = send.apply("nk-1", 0);
        assertTrue(
                first.status() == 201 && !first.id().isEmpty(),
                "BE-023: " + op + " with a new key returned " + first + ", want 201 with an id");
        Response again = send.apply("nk-1", 0);
        assertTrue(
                again.status() == 200 && again.id().equals(first.id()),
                "BE-023: repeating " + op + " returned " + again.status() + " with id \"" + again.id()
                        + "\", want 200 with the same id \"" + first.id()
                        + "\": a repeat is the same resource, not an error or a new one");
        int other = send.apply("nk-1", 1).status();
        assertTrue(
                other == 409 || other == 422,
                "BE-023: " + op + " with a used key and another body returned " + other + ", want 409 or 422");
        assertEquals(
                1, stored.applyAsInt("nk-1"), "BE-023: after repeats of " + op + ", the key is stored more than once");
        List<Response> got = concurrently(Collections.nCopies(CONCURRENT_RETRIES, () -> send.apply("nk-2", 0)));
        boolean oneResource = got.stream()
                .allMatch(response -> (response.status() == 200 || response.status() == 201)
                        && response.id().equals(got.get(0).id()));
        assertTrue(
                oneResource,
                "BE-023: " + CONCURRENT_RETRIES + " concurrent " + op + " with one key answered " + got
                        + "; want 2xx and one id: a lost race returns the winner's resource");
        long created = got.stream().filter(response -> response.status() == 201).count();
        int count = stored.applyAsInt("nk-2");
        assertTrue(
                created == 1 && count == 1,
                "BE-023: " + CONCURRENT_RETRIES + " concurrent " + op + " with one key created " + created
                        + " and stored " + count + " rows, want 1 and 1");
        assertNotEquals(
                first.id(),
                send.apply("nk-3", 0).id(),
                "BE-023: " + op + " with another key returned the first resource");
    }
}
