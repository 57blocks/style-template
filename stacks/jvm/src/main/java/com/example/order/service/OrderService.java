package com.example.order.service;

import com.example.order.repository.OrderRepository;
import com.example.order.repository.OrderRepository.IdempotencyConflictException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.HexFormat;
import org.springframework.stereotype.Service;

/** Business rules; controllers call services, services call repositories. */
@Service
public class OrderService {
    /** What the API returns; repository rows never leave the service. */
    public record OrderDto(long id, String status) {}

    /** How long an Idempotency-Key is honoured: createOrder's x-idempotency-ttl (BE-014). */
    public static final Duration IDEMPOTENCY_TTL = Duration.ofHours(24);

    /** Keys the cleanup job deletes per statement, so one run never holds a long lock. */
    public static final int EXPIRE_BATCH_SIZE = 1000;

    /** Page sizes of listOrders: limit's default and maximum in contracts/api/openapi.yaml (BE-016). */
    public static final int DEFAULT_PAGE_SIZE = 20;

    public static final int MAX_PAGE_SIZE = 100;

    /** A limit outside 1..MAX_PAGE_SIZE or a negative cursor. */
    public static final class InvalidPageException extends RuntimeException {
        private static final long serialVersionUID = 1L;

        public InvalidPageException() {
            super("limit must be between 1 and " + MAX_PAGE_SIZE + ", after must be >= 0");
        }
    }

    /** An order item as the API returns it. */
    public record ItemDto(String sku, long quantity) {}

    /** An order with its items as the API returns it. */
    public record OrderListItem(long id, String status, java.util.List<ItemDto> items) {}

    /** One page of orders; nextAfter is the cursor of the next page, null on the last. */
    public record OrderPage(java.util.List<OrderListItem> items, Long nextAfter) {}

    /** The createOrder request body. */
    public record CreateOrder(long customerId) {
        /** Equal requests have equal fingerprints, whatever their JSON formatting (BE-012). */
        public String fingerprint() {
            try {
                byte[] sum = MessageDigest.getInstance("SHA-256")
                        .digest(("customer_id=" + customerId).getBytes(StandardCharsets.UTF_8));
                return HexFormat.of().formatHex(sum);
            } catch (NoSuchAlgorithmException e) {
                throw new IllegalStateException("SHA-256 is always available", e);
            }
        }
    }

    /** The idempotency key was already used with a different request (BE-012). */
    public static final class IdempotencyKeyReusedException extends RuntimeException {
        private static final long serialVersionUID = 1L;

        public IdempotencyKeyReusedException(String key, Throwable cause) {
            super("idempotency key reused with a different request: " + key, cause);
        }
    }

    /** Thrown when an order does not exist. */
    public static final class OrderNotFoundException extends RuntimeException {
        private static final long serialVersionUID = 1L;

        public OrderNotFoundException(long id) {
            super("order " + id);
        }
    }

    private final OrderRepository orders;

    public OrderService(OrderRepository orders) {
        this.orders = orders;
    }

    /**
     * One of caller's orders (BE-018); another caller's is OrderNotFoundException, the same as a
     * missing one, so ids can't be probed.
     */
    public OrderDto get(String caller, long id) {
        return orders.findById(caller, id)
                .map(row -> new OrderDto(row.id(), row.status()))
                .orElseThrow(() -> new OrderNotFoundException(id));
    }

    /** Creates an order once per caller and idempotency key (BE-009 to BE-013). */
    public OrderDto create(String caller, String idempotencyKey, CreateOrder req) {
        try {
            return new OrderDto(orders.create(caller, idempotencyKey, req.fingerprint(), req.customerId()), "new");
        } catch (IdempotencyConflictException e) {
            throw new IdempotencyKeyReusedException(idempotencyKey, e);
        }
    }

    /** The cleanup job (BE-014): run it on a schedule shorter than the TTL. */
    public long expireIdempotencyKeys() {
        return orders.expireIdempotencyKeys(IDEMPOTENCY_TTL, EXPIRE_BATCH_SIZE);
    }

    /**
     * One page of orders (BE-016). The bounds are checked here, not only in the controller, so no
     * caller can ask the repository for the whole table.
     */
    public OrderPage list(String caller, int limit, long after) {
        if (limit < 1 || limit > MAX_PAGE_SIZE || after < 0) {
            throw new InvalidPageException();
        }
        var rows = orders.listWithItems(caller, limit, after);
        var items = rows.stream()
                .map(o -> new OrderListItem(
                        o.id(),
                        o.status(),
                        o.items().stream()
                                .map(i -> new ItemDto(i.sku(), i.quantity()))
                                .toList()))
                .toList();
        Long next = rows.size() == limit ? rows.get(rows.size() - 1).id() : null;
        return new OrderPage(items, next);
    }

    /**
     * Any caller's order, for support staff. Not owner-scoped, so its route requires the admin role
     * (BE-019).
     */
    public OrderDto getAny(long id) {
        return orders.findAnyById(id)
                .map(row -> new OrderDto(row.id(), row.status()))
                .orElseThrow(() -> new OrderNotFoundException(id));
    }

    /**
     * An order of a region the agent covers, or of a sub-region of one (BE-020). A caller without
     * regions sees nothing; out of scope is OrderNotFoundException, like a missing one.
     */
    public OrderDto getInRegion(java.util.List<String> regions, long id) {
        if (regions == null || regions.isEmpty()) {
            throw new OrderNotFoundException(id);
        }
        return orders.findInRegion(regions, id)
                .map(row -> new OrderDto(row.id(), row.status()))
                .orElseThrow(() -> new OrderNotFoundException(id));
    }
}
