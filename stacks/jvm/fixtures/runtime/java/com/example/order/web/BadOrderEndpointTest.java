package com.example.order.web;

import com.example.order.repository.OrderContract;
import com.example.order.repository.OrderRepository;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

/** Runs the BE-010 contract against a controller that ignores Idempotency-Key; must FAIL. */
class BadOrderEndpointTest {
    @RestController
    static class BadController {
        private final OrderRepository repo;
        private final AtomicInteger seq = new AtomicInteger();

        BadController(OrderRepository repo) {
            this.repo = repo;
        }

        @PostMapping("/orders")
        ResponseEntity<Map<String, Long>> create() {
            return ResponseEntity.status(HttpStatus.CREATED)
                    .body(Map.of("id", repo.create(OrderContract.ALICE, "generated-" + seq.incrementAndGet(), "fingerprint", 1).id()));
        }
    }

    private final OrderContract.Counted db = OrderContract.open();
    private final MockMvc mvc = MockMvcBuilders.standaloneSetup(new BadController(new OrderRepository(db.jdbc))).build();

    @Test
    void badCreateOrderEndpointIgnoresTheHeader() {
        OrderContract.reset(db.jdbc);
        OrderContract.assertIdempotentEndpoint("createOrder",
                (caller, key, variant) -> OrderContract.post(mvc, "/orders", caller, key, variant),
                key -> db.jdbc.sql("SELECT count(*) FROM orders WHERE idempotency_key = :k")
                        .param("k", key).query(Integer.class).single());
    }
}
