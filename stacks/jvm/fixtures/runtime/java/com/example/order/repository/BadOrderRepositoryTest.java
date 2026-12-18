package com.example.order.repository;

import java.util.List;
import org.junit.jupiter.api.Test;

/** Runs the BE-008/BE-009 contract against a deliberately broken repository; must FAIL. */
class BadOrderRepositoryTest {
    private final OrderContract.Counted db = OrderContract.open();

    @Test
    void badListOrdersNPlusOne() {
        OrderContract.assertQueryBudget("listOrders", 2, db.count, n -> {
            OrderContract.reset(db.jdbc);
            for (int i = 0; i < n; i++) db.jdbc.sql("INSERT INTO orders (status) VALUES ('new')").update();
        }, () -> {
            List<Long> ids = db.jdbc.sql("SELECT id FROM orders ORDER BY id").query(Long.class).list();
            ids.forEach(id -> db.jdbc.sql("SELECT * FROM order_items WHERE order_id = :o").param("o", id).query().listOfRows());
            return ids.size();
        });
    }

    @Test
    void badCreateOrderIgnoresTheKey() {
        OrderContract.reset(db.jdbc);
        OrderContract.assertIdempotent("createOrder",
                key -> String.valueOf(db.jdbc.sql("INSERT INTO orders (status) VALUES ('new') RETURNING id").query(Long.class).single()),
                key -> db.jdbc.sql("SELECT count(*) FROM orders WHERE idempotency_key = :k").param("k", key).query(Integer.class).single());
    }
}
