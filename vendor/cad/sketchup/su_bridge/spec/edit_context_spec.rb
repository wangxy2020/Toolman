# frozen_string_literal: true

require_relative "spec_helper"
require "su_bridge"
require "su_bridge/entities/edit_context"

RSpec.describe SuBridge::Entities::EditContext do
  # Translation-only transformations are enough to check the frame changes.
  class Shift
    attr_reader :offset

    def initialize(*offset)
      @offset = offset
    end

    def *(other)
      Shift.new(*offset.zip(other.offset).map { |a, b| a + b })
    end

    def inverse
      Shift.new(*offset.map(&:-@))
    end

    def ==(other)
      other.is_a?(Shift) && other.offset == offset
    end
  end

  class EditEntities
    attr_reader :transformed, :erased, :added
    attr_accessor :owner

    def initialize
      @transformed = []
      @erased = []
      @added = []
    end

    def transform_entities(transform, members)
      @transformed << [transform, members]
    end

    def erase_entities(members)
      @erased.concat(members)
    end

    def add_instance(definition, transform)
      instance = Sketchup::Group.allocate
      owner = @owner
      instance.define_singleton_method(:parent) { owner }
      instance.define_singleton_method(:definition) { definition }
      instance.define_singleton_method(:transformation) { transform }
      instance.define_singleton_method(:name=) { |value| @name = value }
      instance.define_singleton_method(:name) { @name }
      instance.define_singleton_method(:entityID) { 999 }
      @added << instance
      instance
    end
  end

  let(:model) do
    Sketchup::Model.new.tap do |m|
      entities = EditEntities.new
      m.define_singleton_method(:entities) { entities }
    end
  end

  def group(name, parent, shift, id)
    definition = Struct.new(:entities, :instances, :name).new(EditEntities.new, [], name)
    definition.entities.owner = definition
    instance = Sketchup::Group.allocate
    instance.define_singleton_method(:name) { name }
    instance.define_singleton_method(:parent) { parent }
    instance.define_singleton_method(:transformation) { shift }
    instance.define_singleton_method(:definition) { definition }
    instance.define_singleton_method(:entityID) { id }
    definition.instances << instance
    instance
  end

  it "moves nested entities in world coordinates through their parent's frame" do
    structure = group("01_结构", model, Shift.new(1000, 0, 0), 1)
    ceiling = group("吊顶", structure.definition, Shift.new(0, 0, 2500), 2)

    described_class.transform_in_world([ceiling], Shift.new(0, 500, 0))

    transform, members = structure.definition.entities.transformed.first
    expect(members).to eq([ceiling])
    expect(transform).to eq(Shift.new(0, 500, 0))
  end

  it "moves a group into another group without moving it in the world" do
    structure = group("01_结构", model, Shift.new(1000, 0, 0), 1)
    fixtures = group("04_设备洁具", model, Shift.new(0, 2000, 0), 3)
    ceiling = group("吊顶_卫生间", fixtures.definition, Shift.new(10, 20, 2500), 4)

    moved = described_class.move_into([ceiling], structure)

    expect(moved.first.transformation).to eq(Shift.new(-990, 2020, 2500))
    expect(moved.first.name).to eq("吊顶_卫生间")
    expect(fixtures.definition.entities.erased).to eq([ceiling])
  end

  it "refuses to move a group into its own content" do
    structure = group("01_结构", model, Shift.new(0, 0, 0), 1)
    inner = group("011_吊顶", structure.definition, Shift.new(0, 0, 0), 2)

    expect { described_class.move_into([structure], inner) }
      .to raise_error(SuBridge::UndoManager::ValidationError, /into itself or its own content/)
  end

  it "points to create_group when the entity already sits in the target" do
    structure = group("01_结构", model, Shift.new(0, 0, 0), 1)
    floor = group("地面_厨房", structure.definition, Shift.new(0, 0, 0), 2)

    expect { described_class.move_into([floor], structure) }
      .to raise_error(SuBridge::UndoManager::ValidationError, /already directly inside 01_结构.*create_group/)
    expect(structure.definition.entities.added).to be_empty
  end

  it "asks for loose geometry to be grouped before copying" do
    face = Sketchup::Face.new
    face.define_singleton_method(:entityID) { 7 }

    expect { described_class.duplicate(face) }
      .to raise_error(SuBridge::UndoManager::ValidationError, /loose geometry/)
  end
end
