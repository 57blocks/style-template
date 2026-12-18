package com.example.order.web;

import com.example.order.repository.OrderContract;
import com.example.order.repository.OrderRepository;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.http.ResponseEntity;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/**
 * Runs the paging contract against two broken list controllers: one that accepts any limit, one
 * that returns everything when the client sends none. Both must FAIL with BE-016.
 */
class BadPagingEndpointTest {
    @RestController
    static class BadListController {
        private final OrderRepository repo;
        private final int defaultLimit;
        private final boolean checkMax;

        BadListController(OrderRepository repo, int defaultLimit, boolean checkMax) {
            this.repo = repo;
            this.defaultLimit = defaultLimit;
            this.checkMax = checkMax;
        }

        @GetMapping("/orders")
        ResponseEntity<?> list(@RequestParam(name = "limit", required = false) String limit, @RequestParam(name = "after", required = false) String after) {
            int n;
            long a;
            try {
                n = limit == null ? defaultLimit : Integer.parseInt(limit);
                a = after == null ? 0 : Long.parseLong(after);
            } catch (NumberFormatException e) {
                return ResponseEntity.badRequest().build();
            }
            if ((limit != null && (n < 1 || (checkMax && n > 100))) || a < 0) {
                return ResponseEntity.badRequest().build();
            }
            List<OrderRepository.OrderWithItems> rows = repo.listWithItems("alice", n, a);
            Map<String, Object> body = new HashMap<>();
            body.put("items", rows.stream().map(r -> Map.of("id", r.id())).toList());
            body.put("nextAfter", rows.size() == n ? rows.get(rows.size() - 1).id() : null);
            return ResponseEntity.ok(body);
        }
    }

    private final OrderContract.Counted db = OrderContract.open();

    private void run(int defaultLimit, boolean checkMax) {
        MockMvc mvc = MockMvcBuilders.standaloneSetup(
                        new BadListController(new OrderRepository(db.jdbc), defaultLimit, checkMax))
                .build();
        OrderContract.assertPageBounds("listOrders", 100, 20, n -> OrderContract.seedOrders(db.jdbc, n),
                q -> OrderContract.getPage(mvc, "/orders", OrderContract.ALICE, q));
    }

    @Test
    void badPagingNoMaximum() {
        run(20, false);
    }

    @Test
    void badPagingNoDefault() {
        run(1_000_000, true);
    }
}
