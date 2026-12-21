package com.example.web;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;
import java.util.Arrays;
import java.util.List;
import org.springframework.web.method.HandlerMethod;
import org.springframework.web.servlet.HandlerInterceptor;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.json.JsonMapper;

/**
 * Authentication and roles: registered for every handler (see {@link WebConfig}), so every route
 * refuses an anonymous request with 401 unless it is marked {@link PublicEndpoint}, and a caller
 * without a handler's {@link RequiresRole} roles with 403. X-User-Id, X-User-Roles and
 * X-User-Region stand in for a real auth scheme.
 */
public final class CallerInterceptor implements HandlerInterceptor {
    /** The request attribute holding the authenticated caller. */
    public static final String CALLER = "caller";

    /** The request attribute holding the regions the caller covers (empty if none). */
    public static final String REGIONS = "regions";

    /** May read any caller's orders. */
    public static final String ROLE_ADMIN = "admin";

    /** May read the orders of the regions they cover. */
    public static final String ROLE_SUPPORT = "support";

    /** The payment processor, reporting payments. */
    public static final String ROLE_PAYMENT_PROCESSOR = "payment-processor";

    /** May manage the regions below the ones they cover. */
    public static final String ROLE_REGION_ADMIN = "region-admin";

    /** May create and delete top-level regions. */
    public static final String ROLE_REGION_ROOT_ADMIN = "region-root-admin";

    /** Writes the refusal bodies, which are sent before any controller can return an ErrorBody. */
    private static final ObjectMapper JSON = JsonMapper.builder().build();

    /**
     * Opts a handler out of authentication. It must also be {@code security: []} with an
     * x-public-reason in contracts/api/openapi.yaml.
     */
    @Retention(RetentionPolicy.RUNTIME)
    @Target({ElementType.METHOD, ElementType.TYPE})
    public @interface PublicEndpoint {}

    /**
     * The roles a handler (or every handler of a controller) requires; the spec lists the same
     * roles in its x-roles. A signed-in caller without them gets 403.
     */
    @Retention(RetentionPolicy.RUNTIME)
    @Target({ElementType.METHOD, ElementType.TYPE})
    public @interface RequiresRole {
        String[] value();
    }

    @Override
    public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler)
            throws IOException {
        if (handler instanceof HandlerMethod method
                && (method.hasMethodAnnotation(PublicEndpoint.class)
                        || method.getBeanType().isAnnotationPresent(PublicEndpoint.class))) {
            return true;
        }
        String caller = request.getHeader("X-User-Id");
        if (caller == null || caller.isBlank()) {
            refuse(response, HttpServletResponse.SC_UNAUTHORIZED, "unauthenticated");
            return false;
        }
        request.setAttribute(CALLER, caller);
        request.setAttribute(REGIONS, csvHeader(request, "X-User-Region"));
        if (handler instanceof HandlerMethod method && !hasRequiredRoles(method, csvHeader(request, "X-User-Roles"))) {
            refuse(response, HttpServletResponse.SC_FORBIDDEN, "forbidden");
            return false;
        }
        return true;
    }

    /** The comma-separated values of a header, trimmed, without empty ones; empty when it is absent. */
    private static List<String> csvHeader(HttpServletRequest request, String name) {
        String header = request.getHeader(name);
        if (header == null) {
            return List.of();
        }
        return Arrays.stream(header.split(","))
                .map(String::trim)
                .filter(value -> !value.isEmpty())
                .toList();
    }

    private static void refuse(HttpServletResponse response, int status, String error) throws IOException {
        response.setStatus(status);
        response.setContentType("application/json");
        JSON.writeValue(response.getWriter(), new ErrorBody(error));
    }

    private static boolean hasRequiredRoles(HandlerMethod method, List<String> held) {
        RequiresRole required = method.getMethodAnnotation(RequiresRole.class);
        if (required == null) {
            required = method.getBeanType().getAnnotation(RequiresRole.class);
        }
        return required == null || held.containsAll(List.of(required.value()));
    }
}
