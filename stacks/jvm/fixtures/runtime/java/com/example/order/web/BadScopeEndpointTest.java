package com.example.order.web;

import com.example.order.repository.OrderContract;
import com.example.order.repository.OrderRepository;
import com.example.order.service.OrderService;
import com.example.order.service.OrderService.CreateOrder;
import com.example.order.service.OrderService.IdempotencyKeyReusedException;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

/**
 * Runs the endpoint contract against the golden service called with one scope for everybody: keys
 * are global. Bob reusing Alice's key gets her order or a 422 that reveals her key exists. Must
 * FAIL with BE-013.
 */
class BadScopeEndpointTest {
    @RestController
    static class GlobalKeysController {
        private final OrderService orders;

        GlobalKeysController(OrderService orders) {
            this.orders = orders;
        }

        @PostMapping("/orders")
        ResponseEntity<?> create(@RequestHeader(name = "Idempotency-Key", required = false) String key,
                @RequestHeader(name = "X-User-Id", required = false) String caller,
                @RequestBody CreateOrder req) {
            if (key == null || caller == null) {
                return ResponseEntity.badRequest().build();
            }
            try {
                return ResponseEntity.status(HttpStatus.CREATED).body(orders.create("global", key, req));
            } catch (IdempotencyKeyReusedException e) {
                return ResponseEntity.unprocessableContent().build();
            }
        }
    }

    private final OrderContract.Counted db = OrderContract.open();
    private final MockMvc mvc = MockMvcBuilders.standaloneSetup(
                    new GlobalKeysController(new OrderService(new OrderRepository(db.jdbc))))
            .build();

    @Test
    void badCreateOrderEndpointGlobalKeys() {
        OrderContract.reset(db.jdbc);
        OrderContract.assertIdempotentEndpoint("createOrder",
                (caller, key, variant) -> OrderContract.post(mvc, "/orders", caller, key, variant),
                key -> db.jdbc.sql("SELECT count(*) FROM orders WHERE idempotency_key = :k")
                        .param("k", key).query(Integer.class).single());
    }
}
