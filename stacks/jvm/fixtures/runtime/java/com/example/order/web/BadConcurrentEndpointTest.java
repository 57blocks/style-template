package com.example.order.web;

import com.example.order.repository.OrderContract;
import com.example.order.service.OrderService.CreateOrder;
import java.util.Map;
import java.util.Optional;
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
 * Runs the endpoint contract against a check-then-insert controller: sequential retries pass,
 * concurrent ones race past the lookup and hit the unique index. Must FAIL with BE-011. The
 * sleep stands in for the latency between the two statements in production.
 */
class BadConcurrentEndpointTest {
    @RestController
    static class CheckThenInsertController {
        private final JdbcClient jdbc;

        CheckThenInsertController(JdbcClient jdbc) {
            this.jdbc = jdbc;
        }

        @PostMapping("/orders")
        ResponseEntity<?> create(@RequestHeader(name = "Idempotency-Key", required = false) String key,
                @RequestHeader(name = "X-User-Id", required = false) String caller,
                @RequestBody CreateOrder req) throws InterruptedException {
            if (key == null || key.isBlank()) {
                return ResponseEntity.badRequest().build();
            }
            // Compares fingerprints and scopes keys to the caller, so only BE-011 (the race) fails.
            Optional<Map<String, Object>> found = jdbc.sql(
                            "SELECT id, idempotency_fingerprint FROM orders WHERE idempotency_scope = :c AND idempotency_key = :k")
                    .param("c", caller).param("k", key).query().listOfRows().stream().findFirst();
            if (found.isPresent()) {
                if (!req.fingerprint().equals(found.get().get("idempotency_fingerprint"))) {
                    return ResponseEntity.unprocessableContent().build();
                }
                return ResponseEntity.status(HttpStatus.CREATED).body(Map.of("id", found.get().get("id")));
            }
            Thread.sleep(50);
            long id = jdbc.sql("INSERT INTO orders (status, customer_id, idempotency_scope, idempotency_key, idempotency_fingerprint)"
                            + " VALUES ('new', :c, :s, :k, :fp) RETURNING id")
                    .param("c", req.customerId()).param("s", caller).param("k", key).param("fp", req.fingerprint())
                    .query(Long.class).single();
            return ResponseEntity.status(HttpStatus.CREATED).body(Map.of("id", id));
        }
    }

    private final OrderContract.Counted db = OrderContract.open();
    private final MockMvc mvc = MockMvcBuilders.standaloneSetup(new CheckThenInsertController(db.jdbc)).build();

    @Test
    void badCreateOrderEndpointCheckThenInsert() {
        OrderContract.reset(db.jdbc);
        OrderContract.assertIdempotentEndpoint("createOrder",
                (caller, key, variant) -> OrderContract.post(mvc, "/orders", caller, key, variant),
                key -> db.jdbc.sql("SELECT count(*) FROM orders WHERE idempotency_key = :k")
                        .param("k", key).query(Integer.class).single());
    }
}
