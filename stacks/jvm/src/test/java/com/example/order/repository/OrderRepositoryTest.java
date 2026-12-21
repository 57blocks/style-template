package com.example.order.repository;

import org.junit.jupiter.api.Test;

class OrderRepositoryTest {
    private final OrderContract.Counted db = OrderContract.open();
    private final OrderRepository repo = new OrderRepository(db.jdbc);

    private void seedOrders(int n) {
        OrderContract.reset(db.jdbc);
        for (int i = 0; i < n; i++) {
            long id = db.jdbc
                    .sql("INSERT INTO orders (status, owner_id) VALUES ('new', :owner) RETURNING id")
                    .param("owner", OrderContract.ALICE)
                    .query(Long.class)
                    .single();
            for (int j = 0; j < 3; j++) {
                db.jdbc
                        .sql("INSERT INTO order_items (order_id, sku, quantity) VALUES (:o, :s, 1)")
                        .param("o", id)
                        .param("s", "sku-" + i + "-" + j)
                        .update();
            }
        }
    }

    @Test
    void listOrdersStaysWithinItsQueryBudget() {
        OrderContract.assertQueryBudget(
                "listOrders",
                2,
                db.count,
                this::seedOrders,
                () -> repo.listWithItems(OrderContract.ALICE, 100, 0).size());
    }

    @Test
    void createOrderIsIdempotent() {
        OrderContract.reset(db.jdbc);
        OrderContract.assertIdempotent(
                "createOrder",
                key -> String.valueOf(
                        repo.create(OrderContract.ALICE, key, "fingerprint", 1).id()),
                key -> db.jdbc
                        .sql("SELECT count(*) FROM orders WHERE idempotency_key = :k")
                        .param("k", key)
                        .query(Integer.class)
                        .single());
    }
}
