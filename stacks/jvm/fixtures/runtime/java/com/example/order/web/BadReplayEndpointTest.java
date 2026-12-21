package com.example.order.web;

import com.example.order.repository.OrderContract;
import com.example.order.repository.OrderRepository;
import com.example.order.service.OrderService;
import com.example.order.service.OrderService.CreateOrder;
import com.example.order.service.OrderService.OrderDto;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/**
 * Runs the replay check against a controller that stores and dedupes orders through the real
 * service but answers with status "new" whatever is stored, so a retry hides what the order
 * became. Must FAIL with BE-010.
 */
class BadReplayEndpointTest {
    @RestController
    static class FixedStatusController {
        private final OrderService orders;

        FixedStatusController(OrderService orders) {
            this.orders = orders;
        }

        @PostMapping("/orders")
        @ResponseStatus(HttpStatus.CREATED)
        OrderDto create(@RequestHeader(name = "Idempotency-Key", required = false) String key,
                @RequestHeader(name = "X-User-Id", required = false) String caller,
                @RequestBody CreateOrder req) {
            return new OrderDto(orders.create(caller, key, req).id(), "new");
        }
    }

    private final OrderContract.Counted db = OrderContract.open();
    private final MockMvc mvc = MockMvcBuilders.standaloneSetup(
            new FixedStatusController(new OrderService(new OrderRepository(db.jdbc)))).build();

    @Test
    void badCreateOrderEndpointAnswersAReplayWithNew() {
        OrderContract.reset(db.jdbc);
        OrderContract.assertReplayReturnsStored("createOrder",
                (caller, key, variant) -> OrderContract.post(mvc, "/orders", caller, key, variant),
                (id, status) -> db.jdbc.sql("UPDATE orders SET status = :status WHERE id = :id")
                        .param("status", status).param("id", Long.parseLong(id)).update());
    }
}
