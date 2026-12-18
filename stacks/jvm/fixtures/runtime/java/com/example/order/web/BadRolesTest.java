package com.example.order.web;

import com.example.order.repository.OrderContract;
import com.example.order.repository.OrderRepository;
import com.example.order.service.OrderService;
import com.example.order.service.OrderService.OrderDto;
import com.example.web.WebConfig;
import org.junit.jupiter.api.Test;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

/**
 * Runs the role contract against an admin controller that is behind the auth interceptor but has no
 * {@code @RequiresRole}: any signed-in caller reads anyone's order. Must FAIL with BE-019.
 */
class BadRolesTest {
    @RestController
    static class NoRoleAdminController {
        private final OrderService orders;

        NoRoleAdminController(OrderService orders) {
            this.orders = orders;
        }

        @GetMapping("/admin/orders/{id}")
        OrderDto get(@PathVariable("id") long id) {
            return orders.getAny(id);
        }
    }

    private final OrderContract.Counted db = OrderContract.open();

    @Test
    void badAdminRouteWithoutRole() {
        OrderService service = new OrderService(new OrderRepository(db.jdbc));
        MockMvc mvc = MockMvcBuilders.standaloneSetup(new OrderController(service), new NoRoleAdminController(service))
                .addInterceptors(WebConfig.interceptors())
                .build();
        OrderContract.assertRoleCoverage("../../contracts/api/openapi.yaml",
                OrderContract.routesOf(OrderController.class, NoRoleAdminController.class),
                (method, path, roles) -> OrderContract.authedAs(mvc, method, path, roles));
    }
}
