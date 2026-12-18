package com.example.region.web;

import com.example.order.service.OrderService;
import com.example.order.service.OrderService.InvalidPageException;
import com.example.region.service.RegionService;
import com.example.region.service.RegionService.InvalidRegionException;
import com.example.region.service.RegionService.RegionConflictException;
import com.example.region.service.RegionService.RegionNotFoundException;
import com.example.region.service.RegionService.RegionPage;
import com.example.web.CallerInterceptor;
import com.example.web.CallerInterceptor.RequiresRole;
import java.util.List;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestAttribute;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** Region management: the region-admin role, confined to the caller's subtree (BE-016, BE-019..024). */
@RestController
@RequiresRole(RegionController.ROLE_REGION_ADMIN)
public class RegionController {
    public static final String ROLE_REGION_ADMIN = "region-admin";

    /** The public error body. */
    public record ErrorBody(String error) {}

    /** The PUT body. */
    public record PutRegion(String parent) {}

    private final RegionService regions;

    public RegionController(RegionService regions) {
        this.regions = regions;
    }

    /**
     * GET /admin/regions?limit=&after= (BE-016, BE-020): the caller's subtree, a page at a time;
     * after is the previous page's nextAfter.
     */
    @GetMapping("/admin/regions")
    public RegionPage list(
            @RequestAttribute(CallerInterceptor.REGIONS) List<String> covered,
            @RequestParam(name = "limit", required = false) String limit,
            @RequestParam(name = "after", required = false) String after,
            @RequestParam(name = "parent", required = false) String parent,
            @RequestParam(name = "depth", required = false) String depth,
            @RequestParam(name = "sort", required = false) String sort,
            @RequestParam(name = "q", required = false) String q) {
        int n = limit == null ? OrderService.DEFAULT_PAGE_SIZE : parseIntParam(limit);
        return regions.list(
                covered,
                new RegionService.ListQuery(n, after, parent, depth == null ? null : parseIntParam(depth), sort, q));
    }

    @ExceptionHandler(InvalidPageException.class)
    @ResponseStatus(HttpStatus.BAD_REQUEST)
    public ErrorBody invalidPage() {
        return new ErrorBody("limit must be between 1 and 100, after must be a region code");
    }

    private static int parseIntParam(String v) {
        try {
            return Integer.parseInt(v);
        } catch (NumberFormatException e) {
            throw new InvalidPageException();
        }
    }

    /** 201 created, 200 moved or unchanged (BE-023). */
    @PutMapping("/admin/regions/{code}")
    public ResponseEntity<Map<String, String>> put(
            @RequestAttribute(CallerInterceptor.REGIONS) List<String> covered,
            @PathVariable("code") String code,
            @RequestBody(required = false) PutRegion body) {
        String parent = body == null ? null : body.parent();
        boolean created = regions.put(covered, code, parent);
        return ResponseEntity.status(created ? HttpStatus.CREATED : HttpStatus.OK)
                .body(Map.of("code", code, "parent", parent));
    }

    /** 204, then 404 on a repeat (BE-023). */
    @DeleteMapping("/admin/regions/{code}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void delete(
            @RequestAttribute(CallerInterceptor.REGIONS) List<String> covered, @PathVariable("code") String code) {
        regions.delete(covered, code);
    }

    @ExceptionHandler(InvalidRegionException.class)
    @ResponseStatus(HttpStatus.BAD_REQUEST)
    public ErrorBody invalid() {
        return new ErrorBody("invalid region code or parent");
    }

    @ExceptionHandler(RegionNotFoundException.class)
    @ResponseStatus(HttpStatus.NOT_FOUND)
    public ErrorBody notFound() {
        return new ErrorBody("region not found");
    }

    @ExceptionHandler(RegionConflictException.class)
    @ResponseStatus(HttpStatus.CONFLICT)
    public ErrorBody conflict() {
        return new ErrorBody("the region tree doesn't allow this change");
    }
}
