package com.example.order.web;

import com.example.order.repository.OrderContract;
import com.example.order.service.OrderService.CreateOrder;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

/**
 * Runs the endpoint contract against a controller that keys on Idempotency-Key alone (INSERT ... ON
 * CONFLICT, no fingerprint): concurrent-safe, but a reused key with a different body silently
 * returns the first order. Must FAIL with BE-012.
 */
class BadBodyEndpointTest {
    @RestController
    static class IgnoresBodyController {
        private final JdbcClient jdbc;

        IgnoresBodyController(JdbcClient jdbc) {
            this.jdbc = jdbc;
        }

        @PostMapping("/orders")
        ResponseEntity<?> create(@RequestHeader(name = "Idempotency-Key", required = false) String key,
                @RequestHeader(name = "X-User-Id", required = false) String caller,
                @RequestBody CreateOrder req) {
            if (key == null || key.isBlank()) {
                return ResponseEntity.badRequest().build();
            }
            long id = jdbc.sql("INSERT INTO orders (status, customer_id, idempotency_scope, idempotency_key) VALUES ('new', :c, :s, :k)"
                            + " ON CONFLICT (idempotency_scope, idempotency_key) DO NOTHING RETURNING id")
                    .param("c", req.customerId()).param("s", caller).param("k", key).query(Long.class).optional()
                    .orElseGet(() -> jdbc.sql("SELECT id FROM orders WHERE idempotency_scope = :s AND idempotency_key = :k")
                            .param("s", caller).param("k", key).query(Long.class).single());
            return ResponseEntity.status(HttpStatus.CREATED).body(Map.of("id", id));
        }
    }

    private final OrderContract.Counted db = OrderContract.open();
    private final MockMvc mvc = MockMvcBuilders.standaloneSetup(new IgnoresBodyController(db.jdbc)).build();

    @Test
    void badCreateOrderEndpointIgnoresTheBody() {
        OrderContract.reset(db.jdbc);
        OrderContract.assertIdempotentEndpoint("createOrder",
                (caller, key, variant) -> OrderContract.post(mvc, "/orders", caller, key, variant),
                key -> db.jdbc.sql("SELECT count(*) FROM orders WHERE idempotency_key = :k")
                        .param("k", key).query(Integer.class).single());
    }
}
