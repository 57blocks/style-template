package com.example.order.repository;

import org.junit.jupiter.api.Test;

class OrderRepositoryTest {
    private final OrderContract.Counted db = OrderContract.open();
    private final OrderRepository repo = new OrderRepository(db.jdbc);

    private void seedOrders(int n) {
        OrderContract.reset(db.jdbc);
        for (int i = 0; i < n; i++) {
            long id = db.jdbc.sql("INSERT INTO orders (status, owner_id) VALUES ('new', 'alice') RETURNING id").query(Long.class).single();
            for (int j = 0; j < 3; j++) {
                db.jdbc.sql("INSERT INTO order_items (order_id, sku, quantity) VALUES (:o, :s, 1)")
                        .param("o", id).param("s", "sku-" + i + "-" + j).update();
            }
        }
    }

    @Test
    void listOrdersStaysWithinItsQueryBudget() {
        OrderContract.assertQueryBudget("listOrders", 2, db.count, this::seedOrders,
                () -> repo.listWithItems("alice", 100, 0).size());
    }

    @Test
    void createOrderIsIdempotent() {
        OrderContract.reset(db.jdbc);
        OrderContract.assertIdempotent("createOrder",
                key -> String.valueOf(repo.create("alice", key, "fingerprint", 1)),
                key -> db.jdbc.sql("SELECT count(*) FROM orders WHERE idempotency_key = :k")
                        .param("k", key).query(Integer.class).single());
    }

    @Test
    void createOrderKeysExpire() {
        OrderContract.reset(db.jdbc);
        OrderContract.assertKeyExpiry("createOrder", java.time.Duration.ofHours(24), new OrderContract.Expiry() {
            @Override
            public String create(String key) {
                return String.valueOf(repo.create("alice", key, "fingerprint", 1));
            }

            @Override
            public void age(String key, java.time.Duration by) {
                db.jdbc.sql("UPDATE orders SET created_at = now() - make_interval(secs => :s) WHERE idempotency_key = :k")
                        .param("s", (double) by.toSeconds()).param("k", key).update();
            }

            // Batches of 2, so three expired keys take more than one statement.
            @Override
            public void expire(java.time.Duration ttl) {
                repo.expireIdempotencyKeys(ttl, 2);
            }

            @Override
            public int stored(String key) {
                return db.jdbc.sql("SELECT count(*) FROM orders WHERE idempotency_key = :k")
                        .param("k", key).query(Integer.class).single();
            }
        });
    }
}
