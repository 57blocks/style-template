package com.example.order.web;

import com.example.order.repository.OrderContract;
import com.example.order.repository.OrderRepository;
import com.example.order.service.OrderService;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.http.ResponseEntity;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

/**
 * Runs the authorization contracts against two broken apps; both must FAIL: controllers without the
 * auth interceptor plus an undocumented endpoint (BE-017), and an order lookup that ignores the
 * owner (BE-018).
 */
class BadAuthTest {
    @RestController
    static class AdminController {
        @GetMapping("/admin/stats")
        Map<String, Integer> stats() {
            return Map.of("orders", 42);
        }
    }

    @RestController
    static class IgnoresOwnerController {
        private final OrderContract.Counted db;

        IgnoresOwnerController(OrderContract.Counted db) {
            this.db = db;
        }

        @GetMapping("/orders/{id}")
        ResponseEntity<?> get(@PathVariable("id") long id) {
            return db.jdbc.sql("SELECT id, status FROM orders WHERE id = :id").param("id", id).query().listOfRows()
                    .stream().findFirst()
                    .<ResponseEntity<?>>map(row -> ResponseEntity.ok(Map.of("id", row.get("id"), "status", row.get("status"))))
                    .orElseGet(() -> ResponseEntity.notFound().build());
        }
    }

    private final OrderContract.Counted db = OrderContract.open();

    @Test
    void badRoutesWithoutAuth() {
        MockMvc mvc = MockMvcBuilders.standaloneSetup(
                        new OrderController(new OrderService(new OrderRepository(db.jdbc))), new AdminController())
                .build();
        OrderContract.assertRouteCoverage("../../contracts/api/openapi.yaml",
                OrderContract.routesOf(OrderController.class, AdminController.class),
                (method, path) -> OrderContract.anonymous(mvc, method, path));
    }

    @Test
    void badGetOrderIgnoresOwner() {
        OrderContract.reset(db.jdbc);
        MockMvc mvc = MockMvcBuilders.standaloneSetup(new IgnoresOwnerController(db)).build();
        OrderRepository repo = new OrderRepository(db.jdbc);
        OrderContract.assertOwnerScoped("getOrder",
                caller -> String.valueOf(repo.create(caller, "owner-key-" + caller, "fp", 1)),
                (caller, id) -> OrderContract.getAs(mvc, "/orders/" + id, caller, id));
    }
}
