# frozen_string_literal: true

require_relative "spec_helper"
require "su_bridge"
require "su_bridge/entities/group_builder"

RSpec.describe SuBridge::Entities::GroupBuilder do
  # Mirrors SketchUp: add_group in the active edit context moves the members,
  # and the same Ruby objects stay valid with the new group as their parent.
  class FakeGroupEntities
    attr_reader :added, :erased, :active_path_seen
    attr_accessor :owner

    def initialize(model, outside_context: :copy)
      @model = model
      @outside_context = outside_context
      @erased = []
    end

    def add_group(members)
      @added = members
      @active_path_seen = @model.active_path
      definition = Struct.new(:entities).new([])
      if @model.active_entities.equal?(self)
        members.each { |member| member.parent = definition }
        definition.entities.concat(members)
        return FakeNewGroup.new("", definition, owner)
      end

      case @outside_context
      when :copy then definition.entities.concat(members.map { |_member| Member.new(definition) })
      when :top_level
        members.each { |member| member.parent = definition }
        definition.entities.concat(members)
        return FakeNewGroup.new("", definition, Sketchup::Model.new)
      end
      FakeNewGroup.new("", definition, owner)
    end

    def erase_entities(entities)
      @erased.concat(entities)
    end
  end

  class FakeEditModel
    attr_accessor :active_path, :active_entities

    def initialize(allow_path: true)
      @allow_path = allow_path
      @active_path = nil
      @active_entities = :model_entities
    end

    def active_path=(path)
      raise ArgumentError, "invalid path" if path && !@allow_path

      @active_path = path
      @active_entities = path.nil? ? :model_entities : path.last.definition.entities
    end
  end

  FakeNewGroup = Struct.new(:name, :definition, :parent) do
    def entities
      definition.entities
    end
  end

  Member = Struct.new(:parent)

  let(:model) { FakeEditModel.new }

  before { allow(Sketchup).to receive(:active_model).and_return(model) }

  def definition(instance_name, outside_context: :copy)
    defn = Struct.new(:entities, :instances, :name).new(
      FakeGroupEntities.new(model, outside_context: outside_context), [], "组#3"
    )
    defn.entities.owner = defn
    instance = Struct.new(:name, :parent, :definition).new(instance_name, Sketchup::Model.new, defn)
    defn.instances << instance
    defn
  end

  def member(parent)
    Member.new(parent)
  end

  def without_edit_path
    stub = FakeEditModel.new(allow_path: false)
    allow(Sketchup).to receive(:active_model).and_return(stub)
    stub
  end

  it "moves nested members into a sub-group by opening their parent for editing, erasing nothing" do
    structure = definition("01_结构")
    members = [member(structure), member(structure)]

    group, parent = described_class.create(members, "011_吊顶")

    expect(parent).to be(structure)
    expect(group.parent).to be(structure)
    expect(group.entities).to eq(members)
    expect(members.map(&:parent).uniq).to eq([group.definition])
    expect(structure.entities.active_path_seen).to eq([structure.instances.first])
    expect(structure.entities.erased).to be_empty
    expect(model.active_path).to be_nil
    expect(group.name).to eq("011_吊顶")
  end

  it "fails without erasing anything when SketchUp copied instead of moving" do
    without_edit_path
    structure = definition("01_结构", outside_context: :copy)
    members = [member(structure), member(structure)]

    expect { described_class.create(members, "011_吊顶") }
      .to raise_error(SuBridge::UndoManager::ValidationError, /0 of them the members.*left unchanged/)
    expect(structure.entities.erased).to be_empty
  end

  it "fails when the new group lands outside the members' parent" do
    without_edit_path
    structure = definition("01_结构", outside_context: :top_level)
    members = [member(structure), member(structure)]

    expect { described_class.create(members, "011_吊顶") }
      .to raise_error(SuBridge::UndoManager::ValidationError, /got a group in model/)
  end

  it "fails when the new group came out empty" do
    without_edit_path
    structure = definition("01_结构", outside_context: :empty)

    expect { described_class.create([member(structure)], "011_吊顶") }
      .to raise_error(SuBridge::UndoManager::ValidationError, /holding 0/)
  end

  it "says which ids to pass when entity_ids is empty" do
    expect { described_class.create([], "012_地面") }
      .to raise_error(SuBridge::UndoManager::ValidationError, /entity_ids is empty.*query_entities/)
  end

  it "refuses members from different parents and names them" do
    expect do
      described_class.create([member(definition("01_结构")), member(definition("02_门窗"))])
    end.to raise_error(SuBridge::UndoManager::ValidationError, %r{01_结构 / 02_门窗})
  end
end
