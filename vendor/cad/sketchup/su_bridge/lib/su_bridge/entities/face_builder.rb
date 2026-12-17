# frozen_string_literal: true

module SuBridge
  module Entities
    # Builds faces and meshes in SketchUp.
    class FaceBuilder
      # Get Sketchup reference dynamically to avoid constant resolution issues
      def self.sketchup
        ::Object.const_get('Sketchup')
      end

      # Convert mm to inches (SketchUp internal unit)
      def self.mm_to_inch(mm)
        mm.to_f / 25.4
      end

      def self.create_from_vertices(vertices, options = {})
        points = vertices.map { |v| Geom::Point3d.new(mm_to_inch(v[0]), mm_to_inch(v[1]), mm_to_inch(v[2])) }
        raise ::SuBridge::UndoManager::ValidationError, "Need at least 3 vertices" if points.length < 3

        # Check if points are collinear
        if collinear?(points)
          raise ::SuBridge::UndoManager::ValidationError, "Points are collinear"
        end

        face = sketchup.active_model.entities.add_face(points)

        apply_layer(face, options["layer"]) if options["layer"]
        apply_material(face, options["material_id"]) if options["material_id"]

        face
      end

      # Draw a line loop the way the SketchUp line tool does. A closed loop
      # becomes a face, which push_pull can then extrude.
      def self.create_line(points, options = {})
        raise ::SuBridge::UndoManager::ValidationError, "points required" unless points.is_a?(Array) && points.length >= 2

        pts = points.map { |v| Geom::Point3d.new(mm_to_inch(v[0]), mm_to_inch(v[1]), mm_to_inch(v[2] || 0)) }
        closed = options.key?("closed") ? options["closed"] : pts.length >= 3
        if closed && pts.length < 3
          raise ::SuBridge::UndoManager::ValidationError, "closed line needs at least 3 points"
        end
        if closed && collinear?(pts)
          raise ::SuBridge::UndoManager::ValidationError, "Points are collinear"
        end

        model = sketchup.active_model
        group = model.entities.add_group
        span = closed ? pts.length : pts.length - 1
        edges = []
        span.times do |index|
          edges << group.entities.add_line(pts[index], pts[(index + 1) % pts.length])
        end

        face = nil
        if closed
          edges.each { |edge| edge.find_faces if edge && (!edge.respond_to?(:deleted?) || !edge.deleted?) }
          face = group.entities.grep(sketchup.const_get(:Face)).max_by { |item| item.area.to_f }
          face ||= group.entities.add_face(pts)
        end

        apply_layer(group, options["layer"]) if options["layer"]
        apply_layer(face, options["layer"]) if face && options["layer"]
        naming_options = options.merge(
          "entity_id" => (group.respond_to?(:entityID) ? group.entityID : nil)
        )
        SuBridge::Entities::Naming.apply_group_name(group, naming_options, "Line")
        identity = {}
        %w[toolman_floor_id toolman_ceiling_id toolman_space_id toolman_source_id].each do |key|
          value = options[key]
          identity[key] = value.to_s if value && !value.to_s.strip.empty?
        end
        unless identity.empty?
          identity["toolman_generated"] = true
          SuBridge::EntityManager.set_toolman_attrs(group, identity)
        end

        { group: group, face: face }
      end

      # Extrude a face downward by distance_mm so a floor drawn at z=0 keeps its top.
      def self.push_pull(entity, distance_mm)
        depth = distance_mm.to_f.abs
        raise ::SuBridge::UndoManager::ValidationError, "distance must be positive" if depth <= 0

        face = entity
        unless face_entity?(face)
          container = entity.respond_to?(:entities) ? entity.entities : nil
          face = container.grep(sketchup.const_get(:Face)).max_by { |item| item.area.to_f } if container
        end
        raise ::SuBridge::UndoManager::ValidationError, "push_pull needs a face" unless face_entity?(face)

        inches = mm_to_inch(depth)
        if face.normal.z >= 0
          face.pushpull(-inches)
        else
          face.pushpull(inches)
        end
        face
      end

      def self.create_box(corner, width, depth, height, options = {})
        raise ::SuBridge::UndoManager::ValidationError, "All dimensions must be positive" if width <= 0 || depth <= 0 || height <= 0

        x, y, z = corner

        # Create 8 corners of the box (convert mm to inches for SketchUp)
        pts = [
          Geom::Point3d.new(mm_to_inch(x), mm_to_inch(y), mm_to_inch(z)),
          Geom::Point3d.new(mm_to_inch(x + width), mm_to_inch(y), mm_to_inch(z)),
          Geom::Point3d.new(mm_to_inch(x + width), mm_to_inch(y + depth), mm_to_inch(z)),
          Geom::Point3d.new(mm_to_inch(x), mm_to_inch(y + depth), mm_to_inch(z)),
          Geom::Point3d.new(mm_to_inch(x), mm_to_inch(y), mm_to_inch(z + height)),
          Geom::Point3d.new(mm_to_inch(x + width), mm_to_inch(y), mm_to_inch(z + height)),
          Geom::Point3d.new(mm_to_inch(x + width), mm_to_inch(y + depth), mm_to_inch(z + height)),
          Geom::Point3d.new(mm_to_inch(x), mm_to_inch(y + depth), mm_to_inch(z + height)),
        ]

        # Create box as a group of faces
        model = sketchup.active_model
        group = model.entities.add_group

        # Bottom face
        group.entities.add_face(pts[0], pts[1], pts[2], pts[3])
        # Top face
        group.entities.add_face(pts[4], pts[5], pts[6], pts[7])
        # Front face
        group.entities.add_face(pts[0], pts[1], pts[5], pts[4])
        # Back face
        group.entities.add_face(pts[2], pts[3], pts[7], pts[6])
        # Left face
        group.entities.add_face(pts[0], pts[3], pts[7], pts[4])
        # Right face
        group.entities.add_face(pts[1], pts[2], pts[6], pts[5])

        apply_layer(group, options["layer"]) if options["layer"]
        apply_material(group, options["material_id"]) if options["material_id"]
        naming_options = options.merge(
          "entity_id" => (group.respond_to?(:entityID) ? group.entityID : nil)
        )
        SuBridge::Entities::Naming.apply_group_name(group, naming_options, "Box")

        group
      end

      def self.spatial_delta(entity)
        bbox = entity.bounds
        {
          bounding_box: {
            min: [bbox.min.x.to_mm, bbox.min.y.to_mm, bbox.min.z.to_mm],
            max: [bbox.max.x.to_mm, bbox.max.y.to_mm, bbox.max.z.to_mm],
          },
          volume_mm3: calculate_volume(entity),
        }
      end

      def self.apply_layer(entity, layer_name)
        layer = sketchup.active_model.layers[layer_name]
        layer ||= sketchup.active_model.layers.add(layer_name)
        entity.layer = layer
      end

      def self.apply_material(entity, material_id)
        return unless material_id

        material = sketchup.active_model.materials[material_id]
        return unless material

        entity.material = material
      end

      private

      def self.face_entity?(entity)
        entity && entity.respond_to?(:typename) && entity.typename == "Face"
      end

      def self.collinear?(points)
        return false if points.length < 3

        # Check if all points lie on the same line using cross product
        p1, p2, p3 = points[0], points[1], points[2]
        v1 = p2 - p1
        v2 = p3 - p1

        cross = v1.cross(v2)
        cross.length < 0.0001
      end

      def self.calculate_volume(entity)
        # Simplified - would use actual mesh volume calculation
        bbox = entity.bounds
        # Convert from inches to mm (SketchUp internal units)
        bbox.width.to_mm * bbox.depth.to_mm * bbox.height.to_mm
      end
    end
  end
end
