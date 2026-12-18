package com.example.order.repository;

import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

/** The only layer that talks to Postgres (BE-001). */
@Repository
public class OrderRepository {
    /** A row of the orders table. */
    public record OrderRow(long id, String status) {}

    /** An order item. */
    public record ItemRow(String sku, long quantity) {}

    /** An order with its items. */
    public record OrderWithItems(long id, String status, List<ItemRow> items) {}

    private record ItemOfOrder(long orderId, String sku, long quantity) {}

    private final JdbcClient jdbc;

    public OrderRepository(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    /**
     * Every region in scope for :regions: each of them and, through the regions table, everything
     * below them (BE-020). Never upwards: a sub-region doesn't see its parent's rows. Unknown codes
     * give an empty scope; callers must not pass an empty list (SQL has no empty IN list).
     */
    public static final String REGION_SCOPE_SQL = "WITH RECURSIVE scope(code) AS ("
            + " SELECT code FROM regions WHERE code IN (:regions)"
            + " UNION SELECT r.code FROM regions r JOIN scope s ON r.parent = s.code)";

    /** An order whose region is in the scope of regions (BE-020). */
    public Optional<OrderRow> findInRegion(List<String> regions, long id) {
        if (regions.isEmpty()) {
            return Optional.empty();
        }
        return jdbc.sql(REGION_SCOPE_SQL
                        + " SELECT id, status FROM orders WHERE id = :id AND region IN (SELECT code FROM scope)")
                .param("id", id)
                .param("regions", regions)
                .query(OrderRow.class)
                .optional();
    }

    /** Any owner's order, for role-gated support access (BE-019). */
    public Optional<OrderRow> findAnyById(long id) {
        return jdbc.sql("SELECT id, status FROM orders WHERE id = :id")
                .param("id", id)
                .query(OrderRow.class)
                .optional();
    }

    /**
     * One of owner's orders (BE-018); another owner's is empty, like a missing one. Values are bind
     * parameters (:id), never concatenated into SQL (BE-002).
     */
    public Optional<OrderRow> findById(String owner, long id) {
        return jdbc.sql("SELECT id, status FROM orders WHERE id = :id AND owner_id = :owner")
                .param("id", id)
                .param("owner", owner)
                .query(OrderRow.class)
                .optional();
    }

    /**
     * Up to {@code limit} of owner's orders (BE-018) with ids above {@code after}, with their items, in two statements
     * whatever the page size (BE-008). Keyset paging costs the same on every page.
     */
    public List<OrderWithItems> listWithItems(String owner, int limit, long after) {
        Map<Long, OrderWithItems> byId = new LinkedHashMap<>();
        jdbc.sql("SELECT id, status FROM orders WHERE owner_id = :owner AND id > :after ORDER BY id LIMIT :limit")
                .param("limit", limit)
                .param("after", after)
                .param("owner", owner)
                .query(OrderRow.class)
                .list()
                .forEach(o -> byId.put(o.id(), new OrderWithItems(o.id(), o.status(), new ArrayList<>())));
        if (byId.isEmpty()) {
            return List.of();
        }
        jdbc.sql("SELECT order_id, sku, quantity FROM order_items WHERE order_id IN (:ids) ORDER BY id")
                .param("ids", byId.keySet())
                .query(ItemOfOrder.class)
                .list()
                .forEach(it -> byId.get(it.orderId()).items().add(new ItemRow(it.sku(), it.quantity())));
        return List.copyOf(byId.values());
    }

    /** The idempotency key was already used with a different request (BE-012). */
    public static final class IdempotencyConflictException extends RuntimeException {
        private static final long serialVersionUID = 1L;

        public IdempotencyConflictException(String key) {
            super("idempotency key reused with a different request: " + key);
        }
    }

    private record StoredKey(long id, String idempotencyFingerprint) {}

    /**
     * Insert once per (scope, key) (BE-009, BE-011, BE-013): the scope is the caller. A repeat with
     * the same fingerprint returns the first order; another fingerprint is an {@link
     * IdempotencyConflictException} (BE-012).
     */
    public long create(String scope, String idempotencyKey, String fingerprint, long customerId) {
        Optional<Long> inserted = jdbc.sql(
                        "INSERT INTO orders (status, customer_id, owner_id, idempotency_scope, idempotency_key,"
                                + " idempotency_fingerprint) VALUES ('new', :customer, :scope, :scope, :key, :fp)"
                                + " ON CONFLICT (idempotency_scope, idempotency_key) DO NOTHING RETURNING id")
                .param("customer", customerId)
                .param("scope", scope)
                .param("key", idempotencyKey)
                .param("fp", fingerprint)
                .query(Long.class)
                .optional();
        if (inserted.isPresent()) {
            return inserted.get();
        }
        StoredKey stored = jdbc.sql("SELECT id, idempotency_fingerprint FROM orders"
                        + " WHERE idempotency_scope = :scope AND idempotency_key = :key")
                .param("scope", scope)
                .param("key", idempotencyKey)
                .query(StoredKey.class)
                .single();
        if (!fingerprint.equals(stored.idempotencyFingerprint())) {
            throw new IdempotencyConflictException(idempotencyKey);
        }
        return stored.id();
    }

    /**
     * Releases the keys of orders created more than {@code ttl} ago (BE-014), {@code batch} rows
     * per statement so no statement holds many row locks. Orders are kept.
     */
    public long expireIdempotencyKeys(Duration ttl, int batch) {
        long total = 0;
        while (true) {
            int released = jdbc.sql("UPDATE orders SET idempotency_scope = NULL, idempotency_key = NULL,"
                            + " idempotency_fingerprint = NULL WHERE id IN (SELECT id FROM orders"
                            + " WHERE idempotency_key IS NOT NULL AND created_at < now() - make_interval(secs => :secs)"
                            + " ORDER BY created_at LIMIT :batch FOR UPDATE SKIP LOCKED)")
                    .param("secs", (double) ttl.toSeconds())
                    .param("batch", batch)
                    .update();
            total += released;
            if (released < batch) {
                return total;
            }
        }
    }
}
