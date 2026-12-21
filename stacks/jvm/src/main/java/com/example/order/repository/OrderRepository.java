package com.example.order.repository;

import static com.example.region.repository.RegionRepository.REGION_SCOPE_SQL;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

/** Reads and writes orders; the only layer that talks to Postgres. */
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

    /** An order whose region is in the scope of regions. */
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

    /** Any owner's order, for admins. */
    public Optional<OrderRow> findAnyById(long id) {
        return jdbc.sql("SELECT id, status FROM orders WHERE id = :id")
                .param("id", id)
                .query(OrderRow.class)
                .optional();
    }

    /** One of owner's orders; another owner's is empty, like a missing one. */
    public Optional<OrderRow> findById(String owner, long id) {
        return jdbc.sql("SELECT id, status FROM orders WHERE id = :id AND owner_id = :owner")
                .param("id", id)
                .param("owner", owner)
                .query(OrderRow.class)
                .optional();
    }

    /**
     * Up to {@code limit} of owner's orders with ids above {@code after}, with their items, in two
     * statements whatever the page size. Keyset paging costs the same on every page.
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

    /** The idempotency key was already used with a different request. */
    public static final class IdempotencyConflictException extends RuntimeException {
        private static final long serialVersionUID = 1L;

        public IdempotencyConflictException(String key) {
            super("idempotency key reused with a different request: " + key);
        }
    }

    private record StoredKey(long id, String status, String idempotencyFingerprint) {}

    /**
     * Inserts once per (scope, key), the scope being the caller, in one statement two retries can't
     * race past. A repeat with the same fingerprint returns the stored order as it is now; another
     * fingerprint is an {@link IdempotencyConflictException}.
     */
    public OrderRow create(String scope, String idempotencyKey, String fingerprint, long customerId) {
        Optional<OrderRow> inserted = jdbc.sql(
                        "INSERT INTO orders (status, customer_id, owner_id, idempotency_scope, idempotency_key,"
                                + " idempotency_fingerprint) VALUES ('new', :customer, :scope, :scope, :key, :fp)"
                                + " ON CONFLICT (idempotency_scope, idempotency_key) DO NOTHING RETURNING id, status")
                .param("customer", customerId)
                .param("scope", scope)
                .param("key", idempotencyKey)
                .param("fp", fingerprint)
                .query(OrderRow.class)
                .optional();
        if (inserted.isPresent()) {
            return inserted.get();
        }
        StoredKey stored = jdbc.sql("SELECT id, status, idempotency_fingerprint FROM orders"
                        + " WHERE idempotency_scope = :scope AND idempotency_key = :key")
                .param("scope", scope)
                .param("key", idempotencyKey)
                .query(StoredKey.class)
                .single();
        if (!fingerprint.equals(stored.idempotencyFingerprint())) {
            throw new IdempotencyConflictException(idempotencyKey);
        }
        return new OrderRow(stored.id(), stored.status());
    }
}
